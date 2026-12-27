import type { Client, Row, Transaction } from '@libsql/client'
import { z } from 'zod'
import { appliedJobsPredicate } from './appliedJobs'
import { EvidenceError } from './jobEvidence'
import { hash, type Archive } from './jobEvidenceStorage'

const note = z.string().trim().max(1000)
const id = z.number().int().positive().safe()
const basis = z.enum(['user_confirmed', 'ats_receipt'])
const text = z
  .string()
  .max(30000)
  .refine((v) => !!v.trim())
export const receiptRequest = z
  .object({
    application_id: id,
    base_revision: z.number().int().min(0),
    source: z.string().regex(/^[a-f0-9]{64}$/),
    confirmation: z.object({ kind: z.enum(['workflow', 'user_confirmed', 'ats_receipt']), note }).strict(),
    answers: z
      .object({
        coverage: z.enum(['unknown', 'partial', 'complete', 'none']),
        basis: basis.nullable(),
        note,
        selections: z
          .array(
            z
              .object({ id: z.string().uuid(), indices: z.array(z.number().int().min(0)).min(1).max(500) })
              .strict(),
          )
          .max(30),
        manual: z.array(z.object({ question: text, answer: text }).strict()).max(100),
      })
      .strict(),
  })
  .strict()
type RequestData = z.infer<typeof receiptRequest>
type Sql = Pick<Client | Transaction, 'execute'>
const fail = (s: string, status = 400): never => {
  throw new EvidenceError(s, status)
}
const stale = () => fail('The application or evidence changed. Reload before saving.', 409)
const parse = (v: unknown) => {
  try {
    return JSON.parse(String(v))
  } catch {
    return null
  }
}
const digest = (v: unknown) => hash(JSON.stringify(v))
const security =
  /password|\botp\b|passcode|verification.code|access.token|csrf|credit.card|card.number|social.security|\bssn\b|one.time.code|routing.number|bank.account|private.key/i
const sensitive =
  /disabilit|veteran|military status|ethnic|\brace\b|racial|gender|sexual|religio|medical|birth|demographic|pronouns|self.identif|criminal|national origin|marital|\bsex\b|disclosure|e[eo]o|genetic|health condition|voluntary identification|accommodation|signature/i
const restricted = (s: string) => security.test(s) || sensitive.test(s)
const secretValue =
  /(?:-----BEGIN [^\n]*PRIVATE KEY|\bBearer\s+\S{12,}|\b\d{3}-\d{2}-\d{4}\b|\b(?:password|access_token|api_key)\s*[:=]\s*\S+)/i
const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const scalar = (v: unknown) =>
  typeof v === 'boolean' ||
  typeof v === 'number' ||
  (typeof v === 'string' && !!v.trim() && !secretValue.test(v))
function answersFrom(document: Record<string, unknown>) {
  const pages = array(document.pages)
    .filter(plain)
    .flatMap((p) => array(p.fields))
  const responses = plain(document.free_responses) ? array(document.free_responses.responses) : []
  const fields = pages.length ? pages : responses
  return fields.flatMap((v, index) => {
    if (!plain(v)) return []
    const q = v.label ?? v.question,
      a = v.answer
    const type = String(v.type || v.control_type || 'text')
    if (
      typeof q !== 'string' ||
      !q.trim() ||
      restricted([q, v.name, v.autocomplete, v.field_id, type].join(' ')) ||
      /hidden|file|password/i.test(type) ||
      v.sensitive ||
      v.redacted ||
      !((Array.isArray(a) && a.length && a.every(scalar)) || scalar(a))
    )
      return []
    return [{ index, question: q, answer: a, type }]
  })
}
function recordedKind(a: Row) {
  const c = parse(a.confirmation_json)
  if (c?.confirmed !== true || !a.confirmed_at) return null
  return a.confirmation_kind === 'user_confirmed'
    ? 'user_confirmed'
    : a.confirmation_kind === 'ats_receipt' && Array.isArray(c.evidence) && c.evidence.length
      ? 'ats_receipt'
      : null
}
export async function receiptContext(db: Sql, application: number) {
  const a = (
    await db.execute({
      sql: `SELECT id,company,role,date,status,submitted_at,source,application_url,external_id,location,work_mode,resume_type,agent_model,started_at,completed_at,duration_seconds,attempt_id,capture_id,confirmation_kind,confirmed_at,confirmation_json,evidence_refs FROM job_applications WHERE id=? AND ${appliedJobsPredicate}`,
      args: [application],
    })
  ).rows[0]
  if (!a) fail('No counted application found', 404)
  const single = async (sql: string) => (await db.execute({ sql, args: [application] })).rows[0] ?? null
  const link = await single(
    `SELECT c.id,c.status_notes,c.status_updated_at,c.source_url,c.source_job_id,c.ats_job_id,c.ats_tenant FROM job_application_links_v1 l JOIN job_collection c ON c.id=l.collection_id WHERE l.application_id=?`,
  )
  const routing = await single(
    `SELECT ats_provider,discovery_source,ats_job_id,ats_tenant,ats_conflict FROM job_submission_routes_v1 WHERE id=?`,
  )
  const origin = await single('SELECT recorded_at,header FROM job_receipt_origins WHERE application_id=?')
  const pins = (
    await db.execute({
      sql: `SELECT e.kind,e.id,e.name,e.sha256,e.revision,e.collection_id,e.source_url,l.basis,l.note,l.created_at FROM job_evidence_links l JOIN job_evidence e ON e.id=l.evidence_id AND e.kind=l.kind WHERE l.application_id=? ORDER BY e.kind`,
      args: [application],
    })
  ).rows
  if (pins.some((p) => p.kind === 'posting' && p.collection_id !== link?.id))
    fail('Posting pin conflicts with opportunity link', 409)
  const captures = link
    ? (
        await db.execute({
          sql: `SELECT id,capture_session_id,revision,captured_at,content_hash,state,
 CASE WHEN state<>'draft' AND json_extract(document_json,'$.submitted')=1 AND json_extract(document_json,'$.observation_scope')='submitted' AND json_extract(document_json,'$.free_responses.stage')='submitted' THEN 'reported submitted'
 WHEN json_extract(document_json,'$.observation_scope')='filled' THEN 'filled'
 WHEN state='draft' THEN 'draft' ELSE 'unverified' END AS stage
 FROM job_form_captures WHERE collection_id=? AND (application_id=? OR (application_id IS NULL AND NOT EXISTS (SELECT 1 FROM job_application_links_v1 m WHERE m.collection_id=? AND m.application_id<>?))) ORDER BY recorded_at DESC,id LIMIT 100`,
          args: [link.id, application, link.id, application],
        })
      ).rows
    : []
  const { confirmation_json, evidence_refs, ...applicationData } = a
  const proof = { confirmation_json, evidence_refs, original: origin ? parse(origin.header) : null }
  const summary = {
    application: applicationData,
    origin_at: origin?.recorded_at ?? null,
    opportunity: link,
    routing,
    pins,
    captures,
    workflow: recordedKind(a),
  }
  return { summary, proof, source: digest([summary, proof]) }
}
export type ReceiptContext = Awaited<ReturnType<typeof receiptContext>>
export async function reviewCapture(db: Sql, ctx: ReceiptContext, id: string) {
  const entry = ctx.summary.captures.find((c) => c.id === id)
  if (!entry) return fail('Capture does not belong to this application', 409)
  const row = (
    await db.execute({
      sql: 'SELECT document_json,content_hash FROM job_form_captures WHERE id=?',
      args: [id],
    })
  ).rows[0]
  const doc = parse(row?.document_json)
  const fp = hash(
    JSON.stringify(doc, (_, v) =>
      plain(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
    ),
  )
  if (!plain(doc) || row.content_hash !== entry.content_hash || fp !== row.content_hash)
    return fail('Capture integrity check failed', 409)
  return {
    entry,
    fields: answersFrom(doc),
    gaps: array(doc.coverage_gaps)
      .filter((x) => typeof x === 'string' && !restricted(x) && !secretValue.test(x))
      .slice(0, 20),
  }
}
export async function history(db: Sql, application: number) {
  return (
    await db.execute({
      sql: 'SELECT * FROM job_receipt_versions WHERE application_id=? ORDER BY revision DESC',
      args: [application],
    })
  ).rows
}
export async function readReceipt(db: Sql, store: Archive, application: number, revision: number) {
  const r = (
    await db.execute({
      sql: 'SELECT * FROM job_receipt_versions WHERE application_id=? AND revision=?',
      args: [application, revision],
    })
  ).rows[0]
  if (!r) return fail('Receipt not found', 404)
  const bytes = await store.get('receipt', String(r.sha256))
  if (hash(bytes) !== r.sha256 || parse(bytes)?.application?.id !== application)
    throw Error('Receipt integrity failure')
  return bytes
}
async function assemble(db: Sql, ctx: ReceiptContext, b: RequestData) {
  const { confirmation, answers } = b
  const kind = confirmation.kind === 'workflow' ? ctx.summary.workflow : confirmation.kind
  if (
    !kind ||
    (confirmation.kind !== 'workflow' && !confirmation.note) ||
    secretValue.test(confirmation.note)
  )
    fail('Provide a verified confirmation source')
  if (secretValue.test(answers.note)) fail('Remove security data')
  const selections = new Set<string>()
  const captures = []
  for (const selected of [...answers.selections].sort((a, b) => a.id.localeCompare(b.id))) {
    if (selections.has(selected.id) || new Set(selected.indices).size !== selected.indices.length)
      fail('Duplicate capture or answer')
    selections.add(selected.id)
    const r = await reviewCapture(db, ctx, selected.id)
    const fields = r.fields.filter((f) => selected.indices.includes(f.index))
    if (fields.length !== selected.indices.length) fail('Answer unavailable or restricted')
    captures.push({ ...r, fields })
  }
  for (const m of answers.manual)
    if (restricted(m.question) || secretValue.test(m.question) || secretValue.test(m.answer))
      fail('Omit sensitive disclosures and security fields')
  const count = captures.reduce((n, c) => n + c.fields.length, 0) + answers.manual.length
  if (count > 500) fail('Too many answers')
  if ((answers.coverage === 'complete' || answers.coverage === 'partial') !== !!count)
    fail('Answer count and coverage do not match')
  if (answers.coverage !== 'unknown' && (!answers.basis || !answers.note))
    fail('Verify the exact submitted answers or absence of questions')
  if (answers.coverage === 'unknown' && (answers.basis || answers.note))
    fail('Select the coverage you verified')
  const resume = ctx.summary.pins.find((p) => p.kind === 'resume'),
    posting = ctx.summary.pins.find((p) => p.kind === 'posting')
  const gaps = [
    ...(!resume ? ['Exact résumé'] : []),
    ...(!posting ? ['Posting at submission'] : []),
    ...(!ctx.summary.application.submitted_at ? ['Exact submission time'] : []),
    ...(['unknown', 'partial'].includes(answers.coverage) ? ['Complete non-sensitive answers'] : []),
  ]
  const doc = {
    schema: 1,
    source: ctx.source,
    ...ctx.summary,
    proof: ctx.proof,
    confirmation: { ...confirmation, resolved_kind: kind },
    answers: {
      coverage: answers.coverage,
      basis: answers.basis,
      note: answers.note,
      captures,
      manual: answers.manual,
      count,
    },
    gaps,
  }
  const bytes = Buffer.from(JSON.stringify(doc))
  if (bytes.length > 2 * 1024 * 1024) fail('Receipt exceeds 2 MiB', 413)
  return { bytes, kind: String(kind), resume: resume?.id ?? null, posting: posting?.id ?? null, count }
}
export async function saveReceipt(db: Client, store: Archive, input: unknown) {
  const result = receiptRequest.safeParse(input)
  if (!result.success) return fail('Invalid receipt request')
  const b = result.data,
    app = b.application_id
  const ctx = await receiptContext(db, app)
  if (b.source !== ctx.source) stale()
  const doc = await assemble(db, ctx, b)
  const sha = hash(doc.bytes)
  const check = async (sql: Sql) => {
    const latest = (await history(sql, app))[0]
    if (latest?.sha256 === sha) return latest
    if (Number(latest?.revision ?? 0) !== b.base_revision) stale()
    return null
  }
  const prior = await check(db)
  if (prior) {
    await readReceipt(db, store, app, Number(prior.revision))
    return { record: prior, created: false }
  }
  // A pin is not sufficient when the referenced object is missing or corrupt.
  await Promise.all(
    ctx.summary.pins.map((p) => store.get(p.kind === 'resume' ? 'resume' : 'posting', String(p.sha256))),
  )
  // Never hold a database transaction open across an R2 request.
  if ((await store.put('receipt', doc.bytes)) !== sha) throw Error('Write verification failed')
  const tx = await db.transaction('write')
  try {
    const existing = await check(tx)
    if (existing) {
      await tx.commit()
      return { record: existing, created: false }
    }
    if ((await receiptContext(tx, app)).source !== ctx.source) stale()
    const r = await tx.execute({
      sql: `INSERT INTO job_receipt_versions(application_id,revision,sha256,resume_id,posting_id,confirmation,answer_count,coverage) VALUES(?,?,?,?,?,?,?,?) RETURNING *`,
      args: [app, b.base_revision + 1, sha, doc.resume, doc.posting, doc.kind, doc.count, b.answers.coverage],
    })
    await tx.commit()
    return { record: r.rows[0], created: true }
  } finally {
    if (!tx.closed) await tx.rollback()
  }
}
