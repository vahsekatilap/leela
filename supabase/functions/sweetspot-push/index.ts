// Leela's notifications. Called every minute by pg_cron (action "cron", with the shared secret):
// - Sweet spot: works out each baby's next nap or bedtime with the same code as the app
//   (sweetspot.js is built from src/lib/sweetspot.ts), once per sleep.
// - Medicine: when the next dose of a medicine logged with "remind me" is due.
// - Vaccines: two days before and on the day a vaccine visit is due.
// - Summary: the day so far, once every evening at the time each person chose.
// - Time to pump, fridge milk close to 4 days, vitamins not given, the week on Sundays, and
//   "running late": usual activities, bottles, meals and feeds that haven't happened yet.
// Medicine, vaccine and summary code is shared with the app too (alerts.js is built from
// src/lib/alerts.ts). Each person chooses which of these they get (profiles.prefs.alerts); they go
// to every phone where that person turned notifications on. Each one goes out once per phone
// (push_sent). A signed-in person can also ask for a test notification on their own phones
// (action "test"). Deploy with verify_jwt = false: this function checks the secret or the user.
import { createClient } from 'npm:@supabase/supabase-js@2'
import { HISTORY_NEEDED, sweetSpot } from './sweetspot.js'
import { clockText, dayCounts, readStashCount, stashExpiring, stashText, localDay, localMidnight, localMinute, medicinesDue, pumpDue, expectedMl, hoursText, routineNudges, feedNudge, fridgePastNudge, nappyNudge, pumpLongGapNudge, pumpNudge, vitaminsNudge, vitaminsLeft, weekText, readAlerts, summaryText, vaccinePlan, vaccineReminder } from './alerts.js'
import { sendPush, type Vapid } from './webpush.ts'

const DAY = 86_400_000
const H = 3_600_000
const SUBJECT = 'https://vahsekatilap.github.io/leela/'
/** Phones that turned reminders on before the move still have the old address saved. */
const OLD_ADDRESS = /^https:\/\/shiven-goel\.github\.io\/leela\/?/
const appUrl = (sub: { app_url: string | null }) => (sub.app_url ? sub.app_url.replace(OLD_ADDRESS, SUBJECT) : SUBJECT)

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

// deno-lint-ignore no-explicit-any
type Db = any

interface Sub {
  id: string
  user_id: string
  family_id: string
  endpoint: string
  p256dh: string
  auth: string
  lead_min: number
  app_url: string | null
}

function clock(t: number, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(t)
}
function range(a: number, b: number, timeZone: string) {
  const x = clock(a, timeZone)
  const y = clock(b, timeZone)
  return x.slice(-2) === y.slice(-2) ? `${x.slice(0, -3)} – ${y}` : `${x} – ${y}`
}
function localDate(t: number, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(t)
}

async function config(admin: Db): Promise<{ vapid: Vapid; cronSecret: string }> {
  const { data, error } = await admin.rpc('push_config')
  if (error || !data?.vapid_private) throw new Error(`push_config: ${error?.message ?? 'missing keys'}`)
  return { vapid: { publicKey: data.vapid_public, privateJwk: JSON.parse(data.vapid_private), subject: SUBJECT }, cronSecret: data.cron_secret }
}

async function deliver(admin: Db, sub: Sub, message: Record<string, unknown>, vapid: Vapid) {
  try {
    // No Topic header: Mozilla's service holds topic messages back from a connected phone. The
    // notification's tag already replaces an older reminder on the phone.
    const r = await sendPush(sub, message, vapid, { ttl: 1800, urgency: 'high' })
    if (r.gone) {
      await admin.from('push_subscriptions').update({ disabled_at: new Date().toISOString(), disabled_reason: `expired (${r.status})` }).eq('id', sub.id)
    } else if (r.status < 300) {
      await admin.from('push_subscriptions').update({ last_sent_at: new Date().toISOString() }).eq('id', sub.id)
    } else {
      console.error('push refused', r.status, r.detail)
    }
    return r.status
  } catch (e) {
    console.error('push failed', String(e))
    return 0
  }
}

/** Marks one notification as sent to a phone. False if it was already sent (or marking failed). */
async function claim(admin: Db, sub: Sub, childId: string, slot: string): Promise<boolean> {
  const { data: marked, error } = await admin
    .from('push_sent')
    .upsert({ subscription_id: sub.id, child_id: childId, slot }, { onConflict: 'subscription_id,child_id,slot', ignoreDuplicates: true })
    .select('slot')
  if (error) {
    console.error('push_sent', error.message)
    return false // tried again next minute
  }
  return Boolean(marked?.length)
}

async function remind(admin: Db, vapid: Vapid) {
  const now = Date.now()
  const { data: subs } = await admin.from('push_subscriptions').select('id, user_id, family_id, endpoint, p256dh, auth, lead_min, app_url').is('disabled_at', null)
  if (!subs?.length) return { phones: 0, sent: 0 }
  const familyIds = [...new Set((subs as Sub[]).map((s) => s.family_id))]
  const [{ data: families }, { data: members }, { data: kids }] = await Promise.all([
    admin.from('families').select('id, timezone, night_start, night_end').in('id', familyIds).is('deleted_at', null),
    admin.from('family_members').select('family_id, user_id').in('family_id', familyIds).is('removed_at', null),
    admin.from('children').select('id, family_id, name, birth_date, due_date, sex, avatar_path, settings, created_at, deleted_at').in('family_id', familyIds).is('deleted_at', null),
  ])
  const member = new Set((members ?? []).map((m: { family_id: string; user_id: string }) => `${m.family_id}/${m.user_id}`))
  // Phones of people who left, or of families that were closed, stop getting reminders.
  const open = new Set((families ?? []).map((f: { id: string }) => f.id))
  const stale = (subs as Sub[]).filter((s) => !open.has(s.family_id) || !member.has(`${s.family_id}/${s.user_id}`))
  if (stale.length) {
    await admin.from('push_subscriptions').update({ disabled_at: new Date().toISOString(), disabled_reason: 'left the family' }).in('id', stale.map((s) => s.id))
  }
  if (!kids?.length) return { phones: subs.length, sent: 0 }
  // What each person asked for (their choices apply on all their phones).
  const { data: people } = await admin.from('profiles').select('id, prefs').in('id', [...new Set((subs as Sub[]).map((s) => s.user_id))])
  const wants = new Map<string, ReturnType<typeof readAlerts>>((people ?? []).map((p: { id: string; prefs: Record<string, unknown> }) => [p.id, readAlerts(p.prefs)]))
  const want = (sub: Sub) => wants.get(sub.user_id) ?? readAlerts({})

  const kidIds = kids.map((k: { id: string }) => k.id)
  // As many days as the app learns from, so the reminder and the app say the same time.
  const since = new Date(now - HISTORY_NEEDED * DAY).toISOString()
  const sleeps: Record<string, unknown>[] = []
  for (let from = 0; ; from += 1000) {
    const { data } = await admin
      .from('events')
      .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
      .in('child_id', kidIds)
      .eq('type', 'sleep')
      .is('deleted_at', null)
      .gte('started_at', since)
      .order('started_at')
      .range(from, from + 999)
    sleeps.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }

  let sent = 0
  let due = 0
  for (const kid of kids) {
    const fam = (families ?? []).find((f: { id: string }) => f.id === kid.family_id)
    if (!fam) continue
    const spot = sweetSpot(sleeps.filter((e) => e.child_id === kid.id) as never, kid, fam, now)
    const w = spot.next
    // No reminder for going back to sleep in the night.
    if (spot.status !== 'ok' || !w || w.resettle) continue
    const slot = `${localDate(w.center, fam.timezone)}/${w.kind === 'bedtime' ? 'bed' : `nap${w.napNumber ?? ''}`}`
    const endpoints = new Set<string>()
    for (const sub of (subs as Sub[]).filter((s) => s.family_id === kid.family_id && member.has(`${s.family_id}/${s.user_id}`))) {
      if (!want(sub).sweetspot) continue
      if (now < w.start - sub.lead_min * 60_000 || now > w.end) continue
      due++
      // One reminder per phone per sleep, even if the prediction moves a little afterwards. Marking
      // it sent only adds a row that isn't there yet, so the minutes after skip it without an error.
      const { data: marked, error } = await admin
        .from('push_sent')
        .upsert({ subscription_id: sub.id, child_id: kid.id, slot }, { onConflict: 'subscription_id,child_id,slot', ignoreDuplicates: true })
        .select('slot')
      if (error) {
        console.error('push_sent', error.message)
        continue // tried again next minute
      }
      if (!marked?.length) continue // already sent
      if (endpoints.has(sub.endpoint)) continue // two people signed in on one phone: one notification
      endpoints.add(sub.endpoint)
      const mins = Math.round((w.start - now) / 60_000)
      const what = w.kind === 'bedtime' ? 'bedtime' : 'nap'
      const message = {
        title: mins >= 2 ? `${kid.name}’s ${what} sweet spot in ${mins} min` : `${kid.name}’s ${what} sweet spot is now`,
        body: mins >= 10 ? `Sweet spot ${range(w.start, w.end, fam.timezone)}. A good time to start winding down.` : `Sweet spot ${range(w.start, w.end, fam.timezone)}.`,
        tag: `sweetspot-${kid.id}`,
        url: appUrl(sub),
      }
      const status = await deliver(admin, sub, message, vapid)
      await admin.from('push_sent').update({ status }).match({ subscription_id: sub.id, child_id: kid.id, slot })
      if (status >= 200 && status < 300) sent++
    }
  }

  // Medicine, vaccines and the evening summary. Kept apart so a problem here never stops the
  // sweet spot reminders above.
  let other = 0
  try {
    other = await others(admin, vapid, now, subs as Sub[], member, families ?? [], kids, want)
  } catch (e) {
    console.error('other notifications failed', String(e))
  }
  return { phones: subs.length, babies: kids.length, due, sent, other }
}

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>

async function others(admin: Db, vapid: Vapid, now: number, subs: Sub[], member: Set<string>, families: Row[], kids: Row[], want: (s: Sub) => ReturnType<typeof readAlerts>) {
  const kidIds = kids.map((k) => k.id)
  // The last two days of everything (for medicines and today's summary), and every vaccine entry.
  const familyIds = [...new Set(kids.map((k) => k.family_id))]
  const [{ data: recent }, { data: vax }, { data: emptying }] = await Promise.all([
    admin
      .from('events')
      .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
      .in('child_id', kidIds)
      .is('deleted_at', null)
      .gte('started_at', new Date(now - 2 * DAY).toISOString())
      .order('started_at')
      .limit(5000),
    admin
      .from('events')
      .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
      .in('child_id', kidIds)
      .eq('type', 'symptom')
      .eq('data->>kind', 'vaccine')
      .is('deleted_at', null)
      .limit(2000),
    // Two weeks of breastfeeds, pumping and bottles, for "time to pump" and the fridge milk
    // (pumping belongs to the family, not a baby).
    admin
      .from('events')
      .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
      .in('family_id', familyIds)
      .in('type', ['nursing', 'pump', 'bottle'])
      .is('deleted_at', null)
      .gte('started_at', new Date(now - 14 * DAY).toISOString())
      .order('started_at')
      .limit(5000),
  ])
  const events = (recent ?? []) as Row[]
  let sent = 0
  const send = async (sub: Sub, kid: Row, slot: string, message: Row): Promise<boolean> => {
    if (!(await claim(admin, sub, kid.id, slot))) return false
    const status = await deliver(admin, sub, { ...message, url: appUrl(sub) }, vapid)
    await admin.from('push_sent').update({ status }).match({ subscription_id: sub.id, child_id: kid.id, slot })
    if (status >= 200 && status < 300) sent++
    return true
  }

  // Time to pump: once per emptying, from when it's due, for up to 2 hours; Important when a breast
  // has gone 8 hours or more.
  for (const fam of families) {
    const kid = kids.find((k) => k.family_id === fam.id)
    const phones = subs.filter((s) => s.family_id === fam.id && member.has(`${s.family_id}/${s.user_id}`) && want(s).pump)
    if (!kid || !phones.length) continue
    const tz = fam.timezone || 'UTC'
    const famEvents = ((emptying ?? []) as Row[]).filter((e) => e.family_id === fam.id)
    const p = pumpDue(famEvents as never, now, tz)
    if (!p) continue
    if (now >= p.dueAt && now < p.dueAt + 2 * H) {
      const ml = expectedMl(famEvents as never, p.side, now, tz, now)
      const n = pumpNudge(p, [...famEvents, ...events.filter((e) => e.child_id === kid.id)] as never, kid.id, now, tz, ml)
      for (const sub of phones) await send(sub, kid, n.slot, { title: n.title, body: n.body, tag: `pump-${fam.id}`, open: 'pumping' })
    }
    const imp = pumpLongGapNudge(p, now, tz)
    if (imp) for (const sub of phones) if (want(sub).important) await send(sub, kid, imp.slot, { title: imp.title, body: imp.body, tag: `important-${fam.id}`, open: 'pumping' })
  }

  // Fridge milk: once per bottle, from 12 hours before it reaches 4 days (not at night).
  for (const fam of families) {
    const kid = kids.find((k) => k.family_id === fam.id)
    const tz = fam.timezone || 'UTC'
    const hour = Math.floor(localMinute(now, tz) / 60)
    const phones = subs.filter((s) => s.family_id === fam.id && member.has(`${s.family_id}/${s.user_id}`) && want(s).stash)
    if (!kid || !phones.length || hour < 8 || hour >= 22) continue
    const famEvents = ((emptying ?? []) as Row[]).filter((e) => e.family_id === fam.id)
    const counted = readStashCount(kid.settings)
    for (const lot of stashExpiring(famEvents as never, now, 12 * H, counted)) {
      for (const sub of phones) await send(sub, kid, `stash/${lot.id}`, { ...stashText(lot, tz), tag: `stash-${fam.id}`, open: 'pumping' })
    }
    for (const n of fridgePastNudge(famEvents as never, now, tz, counted)) {
      for (const sub of phones) if (want(sub).important) await send(sub, kid, n.slot, { title: n.title, body: n.body, tag: `important-${fam.id}`, open: 'pumping' })
    }
  }

  for (const kid of kids) {
    const fam = families.find((f) => f.id === kid.family_id)
    if (!fam) continue
    const tz = fam.timezone || 'UTC'
    const phones = subs.filter((s) => s.family_id === kid.family_id && member.has(`${s.family_id}/${s.user_id}`))
    if (!phones.length) continue
    const mine = events.filter((e) => e.child_id === kid.id)

    // Medicine: from the moment the next dose is due, for up to 3 hours (a phone that was off).
    const meds = medicinesDue(mine as never, kid.id).filter((m) => now >= m.dueAt && now < m.dueAt + 3 * H)
    for (const m of meds) {
      for (const sub of phones) {
        if (!want(sub).medicine) continue
        await send(sub, kid, `med/${m.eventId}`, {
          title: `${kid.name}’s next ${m.name} is due`,
          body: `Last given ${clockText(m.lastAt, tz)}${m.dose ? ` (${m.dose})` : ''}, ${m.everyH} hours ago. Log it in LAPdiary when it’s given.`,
          tag: `medicine-${kid.id}-${m.name.toLowerCase()}`,
          open: 'today',
        })
      }
    }

    // Vaccines: from 9 in the morning, two days before and on the day.
    const minute = localMinute(now, tz)
    const today = localDay(now, tz)
    if (minute >= 9 * 60 && minute < 21 * 60) {
      const r = vaccineReminder(vaccinePlan(kid as never, (vax ?? []) as never, today), kid.name)
      if (r) {
        for (const sub of phones) {
          if (!want(sub).vaccines) continue
          await send(sub, kid, r.slot, { title: r.title, body: r.body, tag: `vaccines-${kid.id}`, open: 'vaccines' })
        }
      }
    }

    // Vitamins: from 7 in the evening, if one on the baby's list hasn't been given today.
    if (minute >= 19 * 60 && minute < 21 * 60) {
      const midnight = localMidnight(now, tz)
      const left = vitaminsLeft(kid.settings, mine as never, kid.id, midnight, now)
      const yesterday = vitaminsLeft(kid.settings, mine as never, kid.id, localMidnight(midnight - 12 * H, tz), midnight)
      const n = vitaminsNudge(kid.name, left, yesterday, today)
      if (n) {
        for (const sub of phones) {
          if (!(n.important ? want(sub).important || want(sub).vitamins : want(sub).vitamins)) continue
          await send(sub, kid, n.slot, { title: n.title, body: n.body, tag: `vitamins-${kid.id}`, open: 'today' })
        }
      }
    }

    // The day's rhythm, looked at every 5 minutes, 7 am to 10 pm, never while she sleeps, to both
    // parents. Gentle ones (a usual activity, bottle, meal or feed running late) at most 3 a day
    // on each phone; Important ones (a very long stretch without a feed, no wet nappy for hours)
    // whenever they happen, once each.
    if (minute >= 7 * 60 && minute < 22 * 60 && minute % 5 === 0 && phones.some((s) => want(s).routine || want(s).important)) {
      const { data: week } = await admin
        .from('events')
        .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
        .eq('child_id', kid.id)
        .is('deleted_at', null)
        .gte('started_at', new Date(now - 8 * DAY).toISOString())
        .order('started_at')
        .limit(5000)
      const wk = (week ?? []) as Row[]
      if (!wk.some((e) => e.type === 'sleep' && e.timer_state)) {
        const gentle = minute >= 8 * 60 && minute < 21 * 60 + 30 ? routineNudges(wk as never, kid.id, kid.name, now, tz, today) : []
        const important: typeof gentle = []
        // The same days of sleeps and feeds as the app learns from, so both say the same time.
        const { data: month } = await admin
          .from('events')
          .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
          .eq('child_id', kid.id)
          .in('type', ['sleep', 'nursing', 'bottle'])
          .is('deleted_at', null)
          .gte('started_at', new Date(now - HISTORY_NEEDED * DAY).toISOString())
          .order('started_at', { ascending: false })
          .limit(1000)
        const spot = sweetSpot((month ?? wk) as never, kid as never, fam as never, now)
        if (spot.feed && (spot.status === 'ok' || spot.status === 'newborn')) {
          const f = feedNudge(spot.feed as never, spot.ageDays, kid.name, wk as never, kid.id, now, tz)
          if (f?.important) important.push(f)
          else if (f && minute >= 8 * 60 && minute < 21 * 60 + 30) gentle.unshift(f)
        }
        const nappy = nappyNudge(wk as never, kid.id, kid.name, spot.ageDays, now, tz)
        if (nappy) important.push(nappy)
        for (const sub of phones) {
          const w = want(sub)
          if (w.important) for (const n of important) await send(sub, kid, n.slot, { title: n.title, body: n.body, tag: `important-${kid.id}`, open: 'today' })
          if (!w.routine || !gentle.length) continue
          const { count } = await admin
            .from('push_sent')
            .select('slot', { count: 'exact', head: true })
            .eq('subscription_id', sub.id)
            .eq('child_id', kid.id)
            .like('slot', 'late/%')
            .gte('sent_at', new Date(localMidnight(now, tz)).toISOString())
          let left = 3 - (count ?? 0)
          for (const n of gentle) {
            if (left <= 0) break
            if (await send(sub, kid, n.slot, { title: n.title, body: n.body, tag: `late-${kid.id}`, open: 'today' })) left--
          }
        }
      }
    }

    // The week: Sunday from 11 in the morning, against the week before.
    if (new Date(localMidnight(now, tz) + 12 * H).getUTCDay() === 0 && minute >= 11 * 60 && minute < 13 * 60 && phones.some((s) => want(s).weekly)) {
      const { data: fortnight } = await admin
        .from('events')
        .select('id, family_id, child_id, type, started_at, ended_at, timer_state, data, deleted_at')
        .eq('family_id', kid.family_id)
        .is('deleted_at', null)
        .gte('started_at', new Date(now - 16 * DAY).toISOString())
        .order('started_at')
        .limit(10000)
      const days = (i: number) => localMidnight(localMidnight(now, tz) - i * DAY + 12 * H, tz)
      const w = weekText(kid.name, (fortnight ?? []) as never, kid.id, days, kid.settings)
      if (w) {
        for (const sub of phones) {
          if (!want(sub).weekly) continue
          await send(sub, kid, `week/${today}`, { ...w, tag: `week-${kid.id}`, open: 'today' })
        }
      }
    }

    // The evening summary: at each person's chosen time, for up to 2 hours.
    for (const sub of phones) {
      const w = want(sub)
      if (!w.summary) continue
      const [h, m] = w.summaryAt.split(':').map(Number)
      const at = h * 60 + m
      if (minute < at || minute >= at + 120) continue
      const from = localMidnight(now, tz)
      const t = summaryText(kid.name, dayCounts(mine as never, kid.id, from, now))
      await send(sub, kid, `sum/${today}`, { ...t, tag: `summary-${kid.id}`, open: 'today' })
    }
  }
  return sent
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405)
  const url = Deno.env.get('SUPABASE_URL')
  let serviceKey: string | undefined
  try {
    serviceKey = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default
  } catch {
    serviceKey = undefined
  }
  serviceKey ??= Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !serviceKey) return reply({ error: 'server_not_configured' }, 500)
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

  let body: { action?: string; endpoint?: string } = {}
  try {
    body = await req.json()
  } catch {
    /* empty body */
  }
  let cfg: Awaited<ReturnType<typeof config>>
  try {
    cfg = await config(admin)
  } catch (e) {
    console.error(String(e))
    return reply({ error: 'server_not_configured' }, 500)
  }

  if (body.action === 'test') {
    // A test notification to the caller's own phones (or just this one).
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
    const { data: who } = await admin.auth.getUser(token)
    if (!who?.user) return reply({ error: 'not_signed_in' }, 401)
    let q = admin.from('push_subscriptions').select('id, user_id, family_id, endpoint, p256dh, auth, lead_min, app_url').eq('user_id', who.user.id).is('disabled_at', null)
    if (body.endpoint) q = q.eq('endpoint', body.endpoint)
    const { data: subs } = await q
    if (!subs?.length) return reply({ error: 'no_phone' }, 404)
    const statuses = []
    for (const sub of subs as Sub[]) {
      statuses.push(await deliver(admin, sub, { title: 'LAPdiary notifications are on', body: 'This is how LAPdiary’s notifications will look on this phone.', tag: 'leela-test', url: appUrl(sub) }, cfg.vapid))
    }
    return reply({ ok: statuses.some((s) => s >= 200 && s < 300), statuses })
  }

  if (req.headers.get('x-leela-cron') !== cfg.cronSecret) return reply({ error: 'forbidden' }, 403)
  try {
    return reply({ ok: true, ...(await remind(admin, cfg.vapid)) })
  } catch (e) {
    console.error('remind failed', String(e))
    return reply({ error: 'failed' }, 500)
  }
})
