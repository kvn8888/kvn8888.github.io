import type { Client, Transaction, Row } from '@libsql/client'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { hash } from './jobEvidenceStorage'
import { validateCollection } from './jobCollection'
const word = z
  .string()
  .min(1)
  .max(400)
  .refine((s) => !!s.trim() && !/https?:\/\/|[\x00-\x1f]/i.test(s))
export const mailbox = z.enum(['personal', 'rit'])
export const fingerprint = z.string().regex(/^[0-9a-f]{64}$/)
const msg = z.string().regex(/^[0-9a-f]{10,24}$/)
const counter = z.number().int().min(0).max(100)
export const ack = z.object({ ack: msg, digest: fingerprint }).strict()
export const beat = z
  .object({
    heartbeat: z.literal(true),
    stats: z
      .object({ examined: counter, recognized: counter, archived: counter, held: counter, errors: counter })
      .strict(),
  })
  .strict()
const input = z
  .object({
    provider: z.enum(['linkedin', 'jobright', 'handshake']),
    cards: z.array(z.object({ id: z.string(), company: word, role: word, location: word }).strict()).max(25),
    error: z
      .string()
      .regex(/^[a-z_]{3,32}$/)
      .optional(),
    version: z.literal('alerts-1.0.0'),
    message: msg,
    received: z.string().datetime(),
    digest: fingerprint,
  })
  .strict()
type Packet = z.infer<typeof input>
type Card = Packet['cards'][number]
export class AlertError extends Error {
  constructor(
    public status: number,
    public reason: string,
  ) {
    super(reason)
  }
}
function guard(b: unknown, reason = 'invalid_packet', status = 400): asserts b {
  if (!b) throw new AlertError(status, reason)
}
export function validatePacket(raw: unknown, box: string) {
  const checked = input.safeParse(raw)
  guard(checked.success)
  const p = checked.data
  guard((box === 'rit') === (p.provider === 'handshake'), 'wrong_mailbox', 403)
  guard((p.error ? p.cards.length === 0 : p.cards.length > 0) && Date.parse(p.received) <= Date.now() + 60000)
  const { digest, ...body } = p
  guard(hash(JSON.stringify(body)) === digest, 'digest_mismatch')
  const unique = new Map<string, Card>()
  for (const card of p.cards) {
    guard(
      (p.provider === 'jobright'
        ? /^[a-f0-9]{24}$/
        : p.provider === 'handshake'
          ? /^\d{5,12}$/
          : /^\d{7,13}$/
      ).test(card.id),
    )
    const prior = unique.get(card.id)
    guard(!prior || (prior.company === card.company && prior.role === card.role), 'conflicting_duplicate')
    unique.set(card.id, card)
  }
  return p
}
const source = (p: Packet, id: string) =>
  ({
    jobright: 'https://jobright.ai/jobs/info/',
    linkedin: 'https://www.linkedin.com/jobs/view/',
    handshake: 'https://rit.joinhandshake.com/job-search/',
  })[p.provider] + id
function identities(p: Packet, id: string) {
  const url = source(p, id)
  return [`${p.provider}:${id}`, url, ...(p.provider === 'handshake' ? [url.replace('rit.', 'app.')] : [])]
}
type Sql = Pick<Transaction, 'execute'>
async function lookup(db: Sql, p: Packet) {
  const keys = [...new Set(p.cards.flatMap((c) => identities(p, c.id)))]
  const map = new Map<string, Row>()
  if (!keys.length) return map
  const rows = (
    await db.execute({
      sql: `SELECT k.k,c.id,c.resolution_status,c.application_url,c.source_url FROM job_alert_keys k JOIN job_collection c ON c.id=k.collection_id WHERE k.k IN (${keys.map(() => '?').join(',')})`,
      args: keys,
    })
  ).rows
  for (const c of p.cards) {
    const ids = identities(p, c.id)
    const found = rows.filter((r) => ids.includes(String(r.k)))
    guard(new Set(found.map((r) => r.id)).size <= 1, 'ambiguous_identity', 409)
    if (found.length) map.set(c.id, found[0])
  }
  return map
}
function resolved(p: Packet, row: Row) {
  if (row.resolution_status === 'in_board' && p.provider !== 'linkedin') return true
  if (row.resolution_status !== 'resolved') return false
  try {
    const u = new URL(String(row.application_url))
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !/(^|\.)(linkedin\.com|lnkd\.in|linkedin\.cn|jobright\.ai|joinhandshake\.com)$/i.test(u.hostname)
    )
  } catch {
    return false
  }
}
function insert(p: Packet, c: Card) {
  // A native board listing is not an employer-verified destination. LinkedIn is metadata only.
  const row = validateCollection({
    id: randomUUID(),
    source: p.provider,
    source_job_id: c.id,
    source_url: source(p, c.id),
    identity_key: `${p.provider}:${c.id}`,
    company: c.company,
    role: c.role,
    location: c.location,
    first_seen_at: p.received,
    last_seen_at: p.received,
    resolution_status: p.provider === 'linkedin' ? 'unresolved' : 'in_board',
    metadata_json: { origin: 'gmail_alert', parser: p.version, needs_external_verification: true },
  })
  const now = new Date().toISOString()
  const fields = {
    ...row,
    updated_at: now,
    status_updated_at: now,
    status_history_json: JSON.stringify([{ status: 'pending', actor: 'alert-ingest', at: now, notes: null }]),
  }
  return {
    sql: `INSERT INTO job_collection (${Object.keys(fields).join(',')}) VALUES (${Object.keys(fields)
      .map(() => '?')
      .join(',')})`,
    args: Object.values(fields),
  }
}
export async function processAlert(db: Client, box: string, p: Packet, preview = false) {
  const unique = [...new Map(p.cards.map((c) => [c.id, c])).values()]
  const args = [box, p.message]
  if (preview) {
    const seen = await lookup(db, p)
    return {
      matched: seen.size,
      missing: unique.filter((c) => !seen.has(c.id)).map((c) => c.id),
      cards: p.cards.length,
    }
  }
  const tx = await db.transaction('write')
  let created = 0
  try {
    const prev = (
      await tx.execute({
        sql: 'SELECT digest,version,status FROM job_alert_messages WHERE mailbox=? AND message=?',
        args,
      })
    ).rows[0]
    if (prev) guard(prev.digest === p.digest && prev.version === p.version, 'message_changed', 409)
    const seen = await lookup(tx, p)
    const missing = unique.filter((c) => !seen.has(c.id))
    guard(!prev || missing.length === 0, 'missing_receipt_target', 409)
    if (missing.length) {
      await tx.batch(missing.map((c) => insert(p, c)))
      created = missing.length
    }
    const final = created ? await lookup(tx, p) : seen
    const records = p.cards.map((c) => {
      const row = final.get(c.id)
      guard(row, 'missing_readback', 409)
      return { source_id: c.id, collection_id: row.id, resolved: resolved(p, row) }
    })
    const status = p.error ? 'error' : records.every((r) => r.resolved) ? 'ready' : 'review'
    if (prev?.status !== 'archived')
      await tx.execute({
        sql: `INSERT INTO job_alert_messages(mailbox,message,provider,version,digest,received,processed,status,reason,card_count,created_count,records) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mailbox,message) DO UPDATE SET processed=excluded.processed,status=excluded.status,reason=excluded.reason,records=excluded.records`,
        args: [
          ...args,
          p.provider,
          p.version,
          p.digest,
          p.received,
          new Date().toISOString(),
          status,
          p.error || (status === 'review' ? 'unresolved' : null),
          records.length,
          created,
          JSON.stringify(records),
        ],
      })
    await tx.commit()
  } finally {
    if (!tx.closed) await tx.rollback()
  }
  const receipt = (
    await db.execute({
      sql: `SELECT message,digest,version,status,card_count,records,reason FROM job_alert_messages WHERE mailbox=? AND message=?`,
      args,
    })
  ).rows[0]
  guard(
    receipt && receipt.digest === p.digest && Number(receipt.card_count) === p.cards.length,
    'receipt_mismatch',
    409,
  )
  const records = JSON.parse(String(receipt.records))
  guard(
    records.length === p.cards.length && p.cards.every((c, i) => records[i].source_id === c.id),
    'receipt_mismatch',
    409,
  )
  return { ...receipt, records, created }
}
