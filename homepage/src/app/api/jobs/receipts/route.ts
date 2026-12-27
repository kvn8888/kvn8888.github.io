import { auth } from '@/auth'
import { getJobsDb } from '@/lib/jobsDb'
import { EvidenceError } from '@/lib/jobEvidence'
import { archive, enabled } from '@/lib/jobEvidenceStorage'
import { ensureReceipts } from '@/lib/jobReceiptSchema'
import { history, readReceipt, receiptContext, reviewCapture, saveReceipt } from '@/lib/jobReceipts'
export const runtime = 'nodejs'
export const maxDuration = 60
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers })
function numeric(raw: string | null) {
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(+raw) || +raw < 1)
    throw new EvidenceError('Invalid identifier')
  return +raw
}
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
      return json({ error: 'Same origin required' }, 403)
    if (!enabled()) return json({ error: 'Archive unavailable' }, 503)
    const db = await getJobsDb()
    await ensureReceipts(db)
    if (req.method === 'POST') {
      if (!/^application\/json(?:;|$)/i.test(req.headers.get('content-type') || ''))
        return json({ error: 'JSON required' }, 415)
      if (Number(req.headers.get('content-length')) > 524288) return json({ error: 'Request too large' }, 413)
      const raw = await req.text()
      if (Buffer.byteLength(raw) > 524288) return json({ error: 'Request too large' }, 413)
      return json(await saveReceipt(db, archive(), JSON.parse(raw)))
    }
    const app = numeric(q.get('application_id'))
    if (q.has('revision')) {
      const rev = numeric(q.get('revision'))
      const bytes = await readReceipt(db, archive(), app, rev)
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          ...(q.has('download')
            ? { 'Content-Disposition': `attachment; filename="application-${app}-receipt-v${rev}.json"` }
            : {}),
        },
      })
    }
    const ctx = await receiptContext(db, app)
    if (q.has('capture')) return json(await reviewCapture(db, ctx, q.get('capture')!))
    if (q.has('proof')) return json(ctx.proof)
    return json({ ...ctx.summary, source: ctx.source, history: await history(db, app) })
  } catch (e) {
    if (e instanceof EvidenceError) return json({ error: e.message }, e.status)
    if (e instanceof SyntaxError) return json({ error: 'Invalid JSON' }, 400)
    return json({ error: 'Receipt unavailable. No tracker submission was changed.' }, 503)
  }
}
export const GET = handle
export const POST = handle
