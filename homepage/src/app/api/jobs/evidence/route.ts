import { auth } from '@/auth'
import { getJobsDb } from '@/lib/jobsDb'
import { ensureEvidence, enqueueCurrent } from '@/lib/jobEvidenceSchema'
import { archive, enabled } from '@/lib/jobEvidenceStorage'
import { drain, EvidenceError, inventory, link, maxPdf, record, saveResume, uuid } from '@/lib/jobEvidence'

export const runtime = 'nodejs'
export const maxDuration = 60
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers })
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
    const url = new URL(req.url),
      q = url.searchParams
    if (req.method === 'POST' && req.headers.get('origin') !== url.origin)
      return json({ error: 'Same-origin request required' }, 403)
    if (!enabled()) return json({ error: 'Archive unavailable' }, 503)
    if (req.method === 'GET' && q.has('access')) return json({ enabled: true })
    const db = await getJobsDb()
    await ensureEvidence(db)
    if (req.method === 'GET') {
      if (!q.has('download')) return json(await inventory(db, q))
      const e = await record(db, q.get('download')),
        pdf = e.kind === 'resume'
      const bytes = await archive().get(pdf ? 'resume' : 'posting', String(e.sha256))
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...headers,
          'Content-Type': pdf ? 'application/pdf' : 'application/json',
          'Content-Disposition': `attachment; filename="${e.kind}-${e.id}.${pdf ? 'pdf' : 'json'}"`,
        },
      })
    }
    const type = req.headers.get('content-type') || ''
    if (type.startsWith('multipart/form-data')) {
      if (Number(req.headers.get('content-length')) > maxPdf + 65536)
        throw new EvidenceError('File too large', 413)
      const file = (await req.formData()).get('file')
      if (!(file instanceof File)) throw new EvidenceError('PDF file required')
      return json(await saveResume(db, archive(), file))
    }
    if (!type.startsWith('application/json') || Number(req.headers.get('content-length')) > 8192)
      throw new EvidenceError('Expected a small JSON request')
    const body = await req.json().catch(() => null)
    if (body?.action === 'link') return json(await link(db, body))
    if (body?.action === 'seed') return json({ queued: (await enqueueCurrent(db)).rowsAffected })
    if (body?.action === 'drain') return json(await drain(db, archive()))
    if (body?.action === 'snapshot') {
      const id = uuid(body.collection_id)
      await enqueueCurrent(db, id)
      if (
        !(await db.execute({ sql: 'SELECT 1 FROM job_posting_outbox WHERE collection_id=?', args: [id] }))
          .rows.length
      )
        throw new EvidenceError('Full posting required', 409)
      const result = await drain(db, archive(), id)
      if (result.failed) throw new EvidenceError('Snapshot queued for retry', 503)
      return json(result)
    }
    throw new EvidenceError('Unknown operation')
  } catch (error) {
    if (error instanceof EvidenceError) return json({ error: error.message }, error.status)
    return json({ error: 'Archive operation failed. Retry without changing the source.' }, 503)
  }
}
export const GET = handle
export const POST = handle
