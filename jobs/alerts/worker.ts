import { parseAlert, senders, version } from './parser'
// These globals are Google Apps Script's V8 services. No URL supplied by mail is requested.
declare const Gmail: any,
  Utilities: any,
  UrlFetchApp: any,
  ScriptApp: any,
  PropertiesService: any,
  LockService: any,
  MAILBOX: string
const endpoint = 'https://www.kevinc.dev/api/alert-ingest'
const prefix = 'Job Alerts/',
  ok = prefix + 'Ingested',
  review = prefix + 'Review',
  retry = prefix + 'Retry'
const props = () => PropertiesService.getScriptProperties()
const digest = (s: string) =>
  Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map((x: number) => ('0' + (x & 255).toString(16)).slice(-2))
    .join('')
const api = () => Gmail.Users.Messages
function assert(x: unknown): asserts x {
  if (!x) throw Error('guard')
}
export function pair() {
  const p = props()
  let secret = p.getProperty('INGEST_ONLY')
  if (!secret) {
    secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '')
    p.setProperty('INGEST_ONLY', secret)
  }
  // Only a non-usable, one-way registration fingerprint. The bearer never leaves Script Properties except over TLS to the fixed endpoint.
  console.log('Register ' + MAILBOX + ' fingerprint ' + digest(secret))
}
function post(data: unknown) {
  const secret = props().getProperty('INGEST_ONLY')
  assert(secret)
  const r = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + secret },
    payload: JSON.stringify(data),
    followRedirects: false,
    muteHttpExceptions: true,
  })
  assert(r.getResponseCode() === 200)
  const d = JSON.parse(r.getContentText())
  assert(d.mailbox === MAILBOX)
  return d
}
function collect(part: any, out: string[]) {
  if (part.filename || part.body?.attachmentId) return
  if (part.mimeType === 'text/html' && part.body?.data) {
    assert(part.body.data.length <= 700000)
    const d = part.body.data
    const bytes = typeof d === 'string' ? Utilities.base64DecodeWebSafe(d) : d
    out.push(Utilities.newBlob(bytes).getDataAsString('UTF-8'))
  }
  for (const child of part.parts || []) collect(child, out)
}
function labels() {
  const ids: Record<string, string> = {}
  for (const l of Gmail.Users.Labels.list('me').labels || []) ids[l.name] = l.id
  return ids
}
function apply(ids: Record<string, string>, id: string, desired: string) {
  const current = api().get('me', id, { format: 'minimal' })
  assert(
    current.id === id &&
      current.labelIds.includes('INBOX') &&
      !current.labelIds.some((v: string) => ['STARRED', 'TRASH', 'SPAM', 'DRAFT', 'SENT'].includes(v)),
  )
  if (!ids[desired])
    ids[desired] = Gmail.Users.Labels.create(
      { name: desired, labelListVisibility: 'labelShowIfUnread', messageListVisibility: 'show' },
      'me',
    ).id
  const remove = [ids[retry], ids[review]].filter(
    (v) => v && v !== ids[desired] && current.labelIds.includes(v),
  )
  if (desired === ok) remove.push('INBOX')
  if (!current.labelIds.includes(ids[desired]) || remove.length)
    api().modify({ addLabelIds: [ids[desired]], removeLabelIds: remove }, 'me', id)
  const after = api().get('me', id, { format: 'minimal' })
  assert(
    after.id === id &&
      after.labelIds.includes(ids[desired]) &&
      after.labelIds.includes('INBOX') === (desired !== ok) &&
      current.labelIds.includes('UNREAD') === after.labelIds.includes('UNREAD'),
  )
}
export function mayArchive(reply: any, request: any) {
  return (
    !request.error &&
    request.cards.length > 0 &&
    reply.status === 'ready' &&
    reply.message === request.message &&
    reply.digest === request.digest &&
    reply.version === version &&
    Array.isArray(reply.records) &&
    reply.records.length === request.cards.length &&
    reply.records.every(
      (v: any, i: number) =>
        v.source_id === request.cards[i].id && /^[a-f\d-]{36}$/.test(v.collection_id) && v.resolved === true,
    )
  )
}
export function aligned(from: string, results: string[]) {
  const root = from.split('@').pop()!.split('.').slice(-2).join('.').toLowerCase()
  const matches = (v: string | undefined) => !!v && (v === root || v.endsWith('.' + root))
  const google = results.find((s) => /^mx\.google\.com\s*;/i.test(s))?.toLowerCase()
  if (!google) return false
  const parts = google.split(';')
  const pass = parts.find((p) => /^\s*dmarc=pass\b/.test(p))
  if (!pass) {
    // Workspace may deliver through a school gateway. Never trust upstream auth alone.
    return (
      senders.handshake.includes(from) &&
      !parts.some((p) => /^\s*dmarc=/.test(p)) &&
      parts.some((p) => /^\s*spf=pass\b/.test(p)) &&
      parts.some(
        (p) =>
          /^\s*dkim=pass\b/.test(p) && p.match(/\bheader\.i=[^@\s]*@([\w.-]+)/)?.[1] === from.split('@')[1],
      )
    )
  }
  const reported = pass.match(/\bheader\.from=["']?([\w.-]+)/)?.[1]
  if (reported) return matches(reported)
  // Some Workspace relays preserve DMARC pass but omit its header.from.
  return parts.some(
    (p) => /^\s*dkim=pass\b/.test(p) && matches(p.match(/\bheader\.i=[^@\s]*@([\w.-]+)/)?.[1]),
  )
}
function read(m: any) {
  const headers = (key: string) =>
    (m.payload.headers || []).filter((h: any) => h.name.toLowerCase() === key).map((h: any) => h.value)
  const froms = headers('from')
  if (froms.length !== 1) return null
  const from = String(froms[0])
    .match(/(?:^|<)([^<>\s,]+@[^<>\s,]+)>?\s*$/)?.[1]
    ?.toLowerCase()
  if (!from) return null
  if (!aligned(from, headers('authentication-results'))) return null
  if (!(MAILBOX === 'rit' ? senders.handshake : [...senders.jobright, ...senders.linkedin]).includes(from))
    return null
  const html: string[] = []
  collect(m.payload, html)
  if (html.length !== 1) return null
  const parsed = parseAlert(from, headers('subject')[0] || '', html[0])
  if (!parsed) return null
  const result = {
    ...parsed,
    version,
    message: m.id,
    received: new Date(Number(m.internalDate)).toISOString(),
  }
  return { ...result, digest: digest(JSON.stringify(result)) }
}
function work(mode: 'dry' | 'pilot' | 'live') {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(1000)) return
  const stats = {
    mode,
    examined: 0,
    recognized: 0,
    cards: 0,
    created: 0,
    archived: 0,
    held: 0,
    errors: 0,
    ignored: 0,
    templates: {} as Record<string, number>,
  }
  try {
    const ids = labels()
    const allowed = MAILBOX === 'rit' ? senders.handshake : [...senders.jobright, ...senders.linkedin]
    const query = 'in:inbox newer_than:7d -is:starred {' + allowed.map((x) => 'from:' + x).join(' ') + '}'
    const get = (suffix: string, maxResults: number) =>
      api().list('me', { q: query + suffix, maxResults }).messages || []
    const seen = new Set<string>()
    const initial =
      mode === 'dry'
        ? get('', 50)
        : get(' -label:Job-Alerts/Review -label:Job-Alerts/Retry -label:Job-Alerts/Ingested', 35)
    // Select eligible IDs before fetching full bodies so held messages don't starve behind the newest four.
    const due = (suffix: string, limit: number) => {
      const state = props().getProperties()
      return get(suffix, 100)
        .filter((m: any) => Number(state['next_' + m.id] || 0) <= Date.now())
        .slice(0, limit)
    }
    const todo =
      mode === 'live'
        ? [...due(' label:Job-Alerts/Retry', 2), ...initial, ...due(' label:Job-Alerts/Review', 4)]
        : initial
    const start = Date.now()
    const cap = mode === 'pilot' ? 1 : mode === 'dry' ? 50 : 10
    for (const entry of todo) {
      if (stats.recognized >= cap || Date.now() - start > 210000) break
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      stats.examined++
      let approved = false
      try {
        const m = api().get('me', entry.id, { format: 'full' })
        if (
          !m.labelIds.includes('INBOX') ||
          m.labelIds.some((v: string) => ['STARRED', 'TRASH', 'SPAM', 'SENT', 'DRAFT', ids[ok]].includes(v))
        )
          continue
        if (
          mode !== 'dry' &&
          m.labelIds.includes(ids[review]) &&
          Number(props().getProperty('next_' + m.id) || 0) > Date.now()
        )
          continue
        const req = read(m)
        if (!req) {
          stats.ignored++
          continue
        }
        approved = true
        stats.recognized++
        stats.cards += req.cards.length
        const key = req.provider + ':' + (req.error || 'ok')
        stats.templates[key] = (stats.templates[key] || 0) + 1
        if (mode === 'dry') continue
        const reply = post(req)
        assert(reply.message === m.id && reply.digest === req.digest)
        stats.created += Number(reply.created || 0)
        if (mayArchive(reply, req)) {
          apply(ids, m.id, ok)
          stats.archived++
          props().deleteProperty('next_' + m.id)
          try {
            post({ ack: m.id, digest: req.digest })
          } catch {
            stats.errors++
          }
        } else {
          apply(ids, m.id, review)
          props().setProperty('next_' + m.id, String(Date.now() + 12 * 3600000))
          stats.held++
        }
      } catch {
        stats.errors++
        if (approved && mode !== 'dry')
          try {
            apply(ids, entry.id, retry)
          } catch {
            /* never remove INBOX on error */
          }
      }
    }
    if (mode === 'live') {
      const p = props(),
        state = p.getProperties()
      for (const k of Object.keys(state))
        if (k.startsWith('next_') && Number(state[k]) < Date.now() - 86400000) p.deleteProperty(k)
      post({
        heartbeat: true,
        stats: {
          examined: stats.examined,
          recognized: stats.recognized,
          archived: stats.archived,
          held: stats.held,
          errors: stats.errors,
        },
      })
    }
  } finally {
    lock.releaseLock()
    console.log(JSON.stringify(stats))
  }
}
export function dryRun() {
  work('dry')
}
export function pilot() {
  work('pilot')
}
export function hourly() {
  work('live')
}
export function startHourly() {
  assert(post({ check: true }).enabled)
  if (!ScriptApp.getProjectTriggers().some((t: any) => t.getHandlerFunction() === 'hourly'))
    ScriptApp.newTrigger('hourly').timeBased().everyHours(1).create()
  console.log('Hourly ingestion enabled: ' + MAILBOX)
}
export function stopHourly() {
  for (const t of ScriptApp.getProjectTriggers())
    if (t.getHandlerFunction() === 'hourly') ScriptApp.deleteTrigger(t)
}
