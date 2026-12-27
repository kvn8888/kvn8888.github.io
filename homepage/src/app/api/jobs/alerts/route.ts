import { auth } from '@/auth'
import { getJobsDb } from '@/lib/jobsDb'
import { enabled } from '@/lib/jobEvidenceStorage'
import { ensureAlerts } from '@/lib/jobAlertSchema'
import { AlertError, fingerprint, mailbox, validatePacket, processAlert } from '@/lib/jobAlerts'
import { z } from 'zod'
export const runtime = 'nodejs'
const json = (v: unknown, status = 200) =>
  Response.json(v, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' },
  })
async function handle(req: Request) {
  try {
    const email = (await auth())?.user?.email?.trim().toLowerCase()
    if (!email) return json({ error: 'Unauthorized' }, 401)
    if (
      req.headers.has('authorization') ||
      !(process.env.ALLOWED_EMAILS || '')
        .toLowerCase()
        .split(',')
        .map((x) => x.trim())
        .includes(email)
    )
      return json({ error: 'Owner only' }, 403)
    const url = new URL(req.url)
    if (!enabled()) return json({ error: 'Not configured' }, 503)
    if (req.method === 'POST' && req.headers.get('origin') !== url.origin)
      return json({ error: 'Same origin required' }, 403)
    const db = await getJobsDb()
    await ensureAlerts(db)
    if (req.method === 'GET') {
      const [clients, counts, recent] = await db.batch(
        [
          'SELECT mailbox,enabled,heartbeat,stats FROM job_alert_clients ORDER BY mailbox',
          `SELECT status,count(*) n,sum(card_count) cards,sum(created_count) created FROM job_alert_messages GROUP BY status`,
          `SELECT mailbox,message,provider,version,received,processed,status,reason,card_count,created_count,archived,records FROM job_alert_messages ORDER BY processed DESC LIMIT 50`,
        ],
        'read',
      )
      return json({ clients: clients.rows, counts: counts.rows, recent: recent.rows })
    }
    if (
      !req.headers.get('content-type')?.startsWith('application/json') ||
      Number(req.headers.get('content-length')) > 65536
    )
      return json({ error: 'Invalid input' }, 400)
    const body = await req.json()
    const box = mailbox.parse(body.mailbox)
    if (body.action === 'preview')
      return json(await processAlert(db, box, validatePacket(body.packet, box), true))
    if (body.action === 'register') {
      const fp = fingerprint.parse(body.fingerprint)
      const result = await db.execute({
        sql: `INSERT INTO job_alert_clients(mailbox,fingerprint) VALUES(?,?) ON CONFLICT(mailbox) DO UPDATE SET fingerprint=excluded.fingerprint,enabled=1 WHERE job_alert_clients.enabled=0 OR job_alert_clients.fingerprint=excluded.fingerprint`,
        args: [box, fp],
      })
      if (!result.rowsAffected) return json({ error: 'Pause the current client before replacing it' }, 409)
    } else if (body.action === 'pause' || body.action === 'resume')
      await db.execute({
        sql: 'UPDATE job_alert_clients SET enabled=? WHERE mailbox=?',
        args: [body.action === 'resume' ? 1 : 0, box],
      })
    else return json({ error: 'Unknown action' }, 400)
    return json({ ok: true, mailbox: box })
  } catch (e) {
    if (e instanceof z.ZodError || e instanceof SyntaxError) return json({ error: 'Invalid request' }, 400)
    if (e instanceof AlertError) return json({ error: e.reason }, e.status)
    return json({ error: 'Unavailable' }, 503)
  }
}
export const GET = handle
export const POST = handle
