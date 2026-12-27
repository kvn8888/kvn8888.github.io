import { auth } from '@/auth'
import { createClient } from '@libsql/client'
import { investigationPreview } from '@/lib/enrichment/preview'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function json(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export async function GET(request: Request) {
  try {
    const email = (await auth())?.user?.email?.trim().toLowerCase()
    if (!email) return json({ error: 'Unauthorized' }, 401)
    const owners = (process.env.ALLOWED_EMAILS ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
    if (!owners.includes(email) || request.headers.has('authorization'))
      return json({ error: 'Owner only' }, 403)

    // Avoid getJobsDb's cold-start secret schema initialization and write credentials.
    const url = process.env.JOBS_TURSO_DATABASE_URL
    const authToken = process.env.JOBS_TURSO_READ_ONLY_TOKEN
    if (!url || !authToken) return json({ error: 'Preview disabled' }, 503)
    const db = createClient({ url, authToken })
    try {
      return json(await investigationPreview(db, Date.now()))
    } finally {
      db.close()
    }
  } catch {
    return json({ error: 'Preview unavailable' }, 503)
  }
}
