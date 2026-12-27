import { getJobsDb } from '@/lib/jobsDb'
import { archive, enabled, hash } from '@/lib/jobEvidenceStorage'
import { ack, beat, processAlert, validatePacket, AlertError } from '@/lib/jobAlerts'
import type { Client } from '@libsql/client'
export const runtime = 'nodejs'
export const maxDuration = 45
const json = (v: unknown, status = 200) =>
  Response.json(v, { status, headers: { 'Cache-Control': 'private, no-store' } })
async function trace(db: Client, data: object) {
  const bytes = Buffer.from(JSON.stringify(data))
  const sha = hash(bytes)
  // Track expiry before PUT, so even an interrupted upload can be cleaned up.
  await db.execute({
    sql: `INSERT INTO job_alert_traces(sha,expires) VALUES(?,?) ON CONFLICT DO NOTHING`,
    args: [sha, new Date(Date.now() + 7 * 86400000).toISOString()],
  })
  await archive().put('alert-trace', bytes)
}
async function purge(db: Client) {
  const rows = (
    await db.execute({
      sql: 'SELECT sha FROM job_alert_traces WHERE expires<? ORDER BY expires LIMIT 12',
      args: [new Date().toISOString()],
    })
  ).rows
  for (const r of rows) {
    await archive().expireTrace(String(r.sha))
    await db.execute({ sql: 'DELETE FROM job_alert_traces WHERE sha=?', args: [r.sha] })
  }
}
export async function POST(req: Request) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('authorization') || '')?.[1]
  if (!token || !enabled()) return json({ error: 'Unauthorized' }, 401)
  if (
    !/^application\/json(?:;|$)/i.test(req.headers.get('content-type') || '') ||
    Number(req.headers.get('content-length')) > 64000
  )
    return json({ error: 'Invalid packet' }, 400)
  try {
    const db = await getJobsDb()
    const row = (
      await db.execute({
        sql: 'SELECT mailbox FROM job_alert_clients WHERE fingerprint=? AND enabled=1',
        args: [hash(token)],
      })
    ).rows[0]
    if (!row) return json({ error: 'Unauthorized' }, 401)
    const mailbox = String(row.mailbox)
    const raw = await req.text()
    if (Buffer.byteLength(raw) > 64000) return json({ error: 'Oversize packet' }, 413)
    const data = JSON.parse(raw)
    if (data?.check === true) return json({ mailbox, enabled: true })
    const a = ack.safeParse(data)
    if (a.success) {
      const r = await db.execute({
        sql: `UPDATE job_alert_messages SET status='archived',archived=coalesce(archived,?) WHERE mailbox=? AND message=? AND digest=? AND status IN ('ready','archived')`,
        args: [new Date().toISOString(), mailbox, a.data.ack, a.data.digest],
      })
      return json({ mailbox, ok: !!r.rowsAffected }, r.rowsAffected ? 200 : 409)
    }
    const h = beat.safeParse(data)
    if (h.success) {
      await db.execute({
        sql: 'UPDATE job_alert_clients SET heartbeat=?,stats=? WHERE mailbox=?',
        args: [new Date().toISOString(), JSON.stringify(h.data.stats), mailbox],
      })
      await purge(db)
      return json({ mailbox, ok: true })
    }
    const packet = validatePacket(data, mailbox)
    try {
      const result = await processAlert(db, mailbox, packet)
      if ('reason' in result && result.reason)
        await trace(db, {
          mailbox,
          receipt: hash(mailbox + packet.message),
          version: packet.version,
          provider: packet.provider,
          reason: result.reason,
          count: packet.cards.length,
        })
      return json({ mailbox, ...result })
    } catch (e) {
      if (e instanceof AlertError)
        await trace(db, {
          mailbox,
          receipt: hash(mailbox + packet.message),
          provider: packet.provider,
          version: packet.version,
          reason: e.reason,
        })
      throw e
    }
  } catch (e) {
    if (e instanceof AlertError) return json({ error: e.reason }, e.status)
    if (e instanceof SyntaxError) return json({ error: 'Invalid JSON' }, 400)
    return json({ error: 'Retry ingestion' }, 503)
  }
}
