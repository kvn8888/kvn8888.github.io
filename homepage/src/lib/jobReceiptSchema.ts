import type { Client } from '@libsql/client'

// Freeze the first counted write, even for clients that do not know about receipts.
// The header is a tracker observation, NOT a claim of ATS or answer verification.
const time = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
const fields = [
  'company',
  'role',
  'date',
  'status',
  'source',
  'application_url',
  'external_id',
  'collection_id',
  'attempt_id',
  'capture_id',
  'submitted_at',
  'confirmation_kind',
  'confirmed_at',
  'confirmation_json',
  'evidence_refs',
  'resume_type',
  'started_at',
  'completed_at',
  'duration_seconds',
  'agent_model',
]
const counted = (alias: string) => `lower(trim(coalesce(${alias}.status,''))) IN ('','applied','submitted')`
const ddl = [
  `CREATE TABLE IF NOT EXISTS job_receipt_origins(
 application_id INTEGER PRIMARY KEY REFERENCES job_applications(id),recorded_at TEXT NOT NULL DEFAULT (${time}),
 header TEXT NOT NULL CHECK(json_valid(header)))`,
  `CREATE TABLE IF NOT EXISTS job_receipt_versions(
 application_id INTEGER NOT NULL REFERENCES job_applications(id),revision INTEGER NOT NULL CHECK(revision>0),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),recorded_at TEXT NOT NULL DEFAULT (${time}),
 resume_id TEXT REFERENCES job_evidence(id), posting_id TEXT REFERENCES job_evidence(id),
 confirmation TEXT NOT NULL,answer_count INTEGER NOT NULL,coverage TEXT NOT NULL,
 PRIMARY KEY(application_id,revision))`,
  ...['job_receipt_origins', 'job_receipt_versions'].flatMap((table) =>
    ['UPDATE', 'DELETE'].map(
      (action) =>
        `CREATE TRIGGER IF NOT EXISTS ${table}_no_${action} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable receipt'); END`,
    ),
  ),
  ...['INSERT', 'UPDATE OF status'].map(
    (op, i) => `CREATE TRIGGER IF NOT EXISTS job_receipt_start_${i} AFTER ${op} ON job_applications
 WHEN ${counted('NEW')} ${i ? `AND NOT (${counted('OLD')})` : ''}
 BEGIN INSERT INTO job_receipt_origins(application_id,header) VALUES(NEW.id,json_object(${fields.map((k) => `'${k}',NEW.${k}`).join(',')})) ON CONFLICT DO NOTHING; END`,
  ),
]
const ready = new WeakSet<Client>()
export async function ensureReceipts(db: Client) {
  if (ready.has(db)) return
  await db.batch(ddl, 'write')
  ready.add(db)
}
