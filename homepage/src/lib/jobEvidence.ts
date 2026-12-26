import { randomUUID } from 'node:crypto'
import type { Client, Row } from '@libsql/client'
import { hash, type Archive } from './jobEvidenceStorage'

export class EvidenceError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message)
  }
}
export function uuid(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value))
    throw new EvidenceError('Invalid identifier')
  return value
}
export const maxPdf = 4 * 1024 * 1024
export async function saveResume(db: Client, store: Archive, file: File) {
  if (
    !file ||
    file.type !== 'application/pdf' ||
    !file.name.toLowerCase().endsWith('.pdf') ||
    file.size > maxPdf
  )
    throw new EvidenceError('Choose a PDF up to 4 MiB')
  const bytes = Buffer.from(await file.arrayBuffer())
  const text = bytes.toString('latin1')
  const end = text.match(/startxref\s+(\d+)\s+%%EOF\s*$/)
  if (
    !/^%PDF-(1\.[0-7]|2\.0)\s/.test(text) ||
    !end ||
    !/^\s*(xref\b|\d+\s+\d+\s+obj\b)/.test(text.slice(Number(end[1]))) ||
    !text.includes('endobj')
  )
    throw new EvidenceError('Not a complete PDF')
  const name = file.name.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(-180)
  const digest = hash(bytes)
  const lookup = () =>
    db.execute({ sql: "SELECT * FROM job_evidence WHERE kind='resume' AND sha256=?", args: [digest] })
  const prior = (await lookup()).rows[0]
  if (prior) {
    await store.get('resume', digest)
    return { record: prior, created: false }
  }
  await store.put('resume', bytes)
  const result = await db.execute({
    sql: `INSERT INTO job_evidence(id,kind,sha256,content_hash,name,bytes,provenance)
    VALUES (?,'resume',?,?,?,?,'owner_upload') ON CONFLICT DO NOTHING RETURNING *`,
    args: [randomUUID(), digest, digest, name, bytes.length],
  })
  return { record: result.rows[0] ?? (await lookup()).rows[0], created: !!result.rows.length }
}

// Preserve verbatim input separately from the comparison key. Source URL changes,
// tracking parameters, refresh timestamps and status edits are not new postings.
export function postingHash(p: Record<string, string | null>) {
  const clean = (s: unknown) =>
    String(s ?? '')
      .normalize('NFC')
      .replace(/\s+/gu, ' ')
      .trim()
  return hash(
    JSON.stringify(
      [
        p.company,
        p.role,
        p.description,
        p.location,
        p.work_mode,
        p.employment_type,
        p.posted_at || p.posted_at_raw,
      ]
        .map(clean)
        .concat(Array.from(new Set<string>(JSON.parse(p.locations_json || '[]').map(clean))).sort()),
    ),
  )
}
async function flushOne(db: Client, store: Archive, row: Row) {
  const p = JSON.parse(String(row.payload)),
    content = postingHash(p)
  const latest = (
    await db.execute({
      sql: 'SELECT revision,content_hash FROM job_evidence WHERE collection_id=? ORDER BY revision DESC LIMIT 1',
      args: [row.collection_id],
    })
  ).rows[0]
  const remove = { sql: 'DELETE FROM job_posting_outbox WHERE seq=?', args: [row.seq] }
  if (latest?.content_hash === content) {
    await db.execute(remove)
    return 0
  }
  const bytes = Buffer.from(
    JSON.stringify({ schema: 1, provenance: row.provenance, captured_at: row.captured_at, posting: p }),
  )
  const sha = await store.put('posting', bytes)
  // The queue item is a one-use commit guard. Concurrent drains can upload
  // the same key but only one can append a revision and consume this sequence.
  const [added] = await db.batch(
    [
      {
        sql: `INSERT INTO job_evidence
    (id,kind,sha256,content_hash,name,bytes,collection_id,revision,source_version,source_url,observed_at,provenance)
    SELECT ?,'posting',?,?,?,?,collection_id,?,source_version,?,?,provenance FROM job_posting_outbox WHERE seq=?`,
        args: [
          randomUUID(),
          sha,
          content,
          [p.company, p.role].filter(Boolean).join(' · ') || 'Posting',
          bytes.length,
          Number(latest?.revision ?? 0) + 1,
          p.source_url,
          p.last_seen_at,
          row.seq,
        ],
      },
      remove,
    ],
    'write',
  )
  return added.rowsAffected
}
export async function drain(db: Client, store: Archive, id?: string) {
  const { rows } = await db.execute({
    sql: `SELECT * FROM job_posting_outbox o WHERE ${id ? 'collection_id=? AND ' : ''}
    NOT EXISTS (SELECT 1 FROM job_posting_outbox prev WHERE prev.collection_id=o.collection_id AND prev.seq<o.seq)
    ORDER BY seq LIMIT 12`,
    args: id ? [id] : [],
  })
  let created = 0,
    failed = 0
  for (let i = 0; i < rows.length; i += 4) {
    const results = await Promise.allSettled(rows.slice(i, i + 4).map((r) => flushOne(db, store, r)))
    for (const result of results) {
      if (result.status === 'fulfilled') created += result.value
      else failed++
    }
  }
  return { processed: rows.length, created, failed, pending: await pending(db) }
}
export async function pending(db: Client) {
  return Number((await db.execute('SELECT count(*) AS n FROM job_posting_outbox')).rows[0].n)
}
export async function record(db: Client, id: unknown) {
  const item = (await db.execute({ sql: 'SELECT * FROM job_evidence WHERE id=?', args: [uuid(id)] })).rows[0]
  if (!item) throw new EvidenceError('Evidence not found', 404)
  return item
}
const related = `SELECT c.id FROM job_collection c JOIN job_applications a ON a.id=? WHERE a.collection_id=c.id OR
  (a.collection_id IS NULL AND EXISTS (SELECT 1 FROM json_each(c.application_ids_json) j WHERE CAST(j.value AS TEXT)=CAST(a.id AS TEXT)))`
function appId(value: unknown) {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) throw new EvidenceError('Invalid application')
  return n
}
export async function link(db: Client, b: Record<string, unknown>) {
  const e = await record(db, b.evidence_id)
  const note = typeof b.note === 'string' ? b.note.trim() : ''
  if (!note || note.length > 500)
    throw new EvidenceError('Provide a short source or reason (up to 500 characters)')
  const planned = b.basis === 'planned'
  if (
    planned
      ? e.kind !== 'resume' || b.application_id != null
      : !['receipt', 'user_confirmed'].includes(String(b.basis)) || b.collection_id != null
  )
    throw new EvidenceError('Explicit verification required')
  const app = planned ? null : appId(b.application_id),
    collection = planned ? uuid(b.collection_id) : null
  if (planned) {
    if (
      !(await db.execute({ sql: 'SELECT id FROM job_collection WHERE id=?', args: [collection] })).rows.length
    )
      throw new EvidenceError('Opportunity not found', 404)
  } else {
    const found = await db.execute({
      sql: `SELECT id FROM job_applications WHERE id=? AND (status IS NULL OR lower(trim(status)) IN ('','applied','submitted'))`,
      args: [app],
    })
    if (!found.rows.length) throw new EvidenceError('A counted application is required', 409)
    if (
      e.kind === 'posting' &&
      !(await db.execute({ sql: `SELECT id FROM (${related}) WHERE id=?`, args: [app, e.collection_id] }))
        .rows.length
    )
      throw new EvidenceError('This posting belongs to another opportunity', 409)
  }
  const result = await db.execute({
    sql: `INSERT INTO job_evidence_links (evidence_id,kind,application_id,collection_id,basis,note) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`,
    args: [e.id, e.kind, app, collection, String(b.basis), note],
  })
  if (result.rows.length) return result.rows[0]
  const prior = (
    await db.execute({
      sql: `SELECT * FROM job_evidence_links WHERE evidence_id=? AND application_id IS ? AND collection_id IS ?`,
      args: [e.id, app, collection],
    })
  ).rows[0]
  if (!prior) throw new EvidenceError('That application already has a different verified version', 409)
  return prior
}
export async function inventory(db: Client, q: URLSearchParams) {
  const c = q.has('collection_id') ? uuid(q.get('collection_id')) : null,
    a = q.has('application_id') ? appId(q.get('application_id')) : null
  if (a && c) throw new EvidenceError('Select one subject')
  const args = c ? [c] : a ? [a, a] : []
  const where = c
    ? 'AND collection_id=?'
    : a
      ? `AND (collection_id IN (${related}) OR id IN (SELECT evidence_id FROM job_evidence_links WHERE application_id=?))`
      : ''
  const [resumes, postings, links, count] = await db.batch(
    [
      "SELECT * FROM job_evidence WHERE kind='resume' ORDER BY created_at DESC",
      {
        sql: `SELECT * FROM job_evidence WHERE kind='posting' ${where} ORDER BY created_at DESC,revision DESC ${a || c ? '' : 'LIMIT 30'}`,
        args,
      },
      {
        sql: `SELECT * FROM job_evidence_links WHERE ${a ? 'application_id=?' : c ? 'collection_id=?' : '0'}`,
        args: a ? [a] : c ? [c] : [],
      },
      'SELECT count(*) AS n FROM job_posting_outbox',
    ],
    'read',
  )
  return {
    resumes: resumes.rows,
    postings: postings.rows,
    links: links.rows,
    pending: Number(count.rows[0].n),
  }
}
