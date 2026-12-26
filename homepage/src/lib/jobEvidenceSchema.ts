import type { Client } from '@libsql/client'

// No alteration of tracker tables. Capture the exact source row in the same
// transaction as its edit; the R2 writer can be retried after a cold start.
const fields = [
  'id',
  'version',
  'company',
  'role',
  'description',
  'description_status',
  'location',
  'locations_json',
  'work_mode',
  'employment_type',
  'posted_at',
  'posted_at_raw',
  'source',
  'source_job_id',
  'source_url',
  'canonical_url',
  'application_url',
  'ats_provider',
  'ats_tenant',
  'ats_job_id',
  'first_seen_at',
  'last_seen_at',
  'updated_at',
]
const substantive = [
  'company',
  'role',
  'description',
  'description_status',
  'location',
  'locations_json',
  'work_mode',
  'employment_type',
  'posted_at',
  'posted_at_raw',
]
const timestamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
const payload = (alias: string) => `json_object(${fields.map((f) => `'${f}',${alias}.${f}`).join(',')})`
const full = (alias: string) => `${alias}.description_status='full' AND length(trim(${alias}.description))>0`
const queue = 'INSERT INTO job_posting_outbox(collection_id,source_version,provenance,payload)'
const triggers = ['INSERT', `UPDATE OF ${substantive.join(',')}`].map(
  (event, i) => `
  CREATE TRIGGER IF NOT EXISTS job_archive_capture_${i} AFTER ${event} ON job_collection
  WHEN ${full('NEW')} ${i ? `AND (${substantive.map((f) => `OLD.${f} IS NOT NEW.${f}`).join(' OR ')})` : ''}
  BEGIN ${queue} VALUES(NEW.id,NEW.version,'tracker_change',${payload('NEW')}) ON CONFLICT DO NOTHING; END`,
)
const schema = [
  `CREATE TABLE IF NOT EXISTS job_evidence (
    id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('resume','posting')),
    sha256 TEXT NOT NULL CHECK(length(sha256)=64), content_hash TEXT NOT NULL,
    name TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), created_at TEXT NOT NULL DEFAULT (${timestamp}),
    collection_id TEXT REFERENCES job_collection(id), revision INTEGER, source_version INTEGER,
    source_url TEXT, observed_at TEXT, provenance TEXT NOT NULL,
    CHECK((kind='resume' AND collection_id IS NULL AND revision IS NULL) OR
      (kind='posting' AND collection_id IS NOT NULL AND revision>0 AND source_version IS NOT NULL)),
    UNIQUE(collection_id,revision), UNIQUE(collection_id,source_version))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS job_pdf_bytes ON job_evidence(sha256) WHERE kind='resume'`,
  `CREATE INDEX IF NOT EXISTS job_evidence_recent ON job_evidence(kind,created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS job_evidence_links (
    evidence_id TEXT NOT NULL REFERENCES job_evidence(id), kind TEXT NOT NULL CHECK(kind IN ('resume','posting')),
    application_id INTEGER REFERENCES job_applications(id), collection_id TEXT REFERENCES job_collection(id),
    basis TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (${timestamp}),
    CHECK((basis='planned' AND kind='resume' AND collection_id IS NOT NULL AND application_id IS NULL)
      OR (basis IN ('receipt','user_confirmed') AND application_id IS NOT NULL AND collection_id IS NULL)),
    UNIQUE(application_id,kind), UNIQUE(collection_id,evidence_id))`,
  `CREATE TABLE IF NOT EXISTS job_posting_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, collection_id TEXT NOT NULL REFERENCES job_collection(id),
    source_version INTEGER NOT NULL, provenance TEXT NOT NULL, payload TEXT NOT NULL,
    captured_at TEXT NOT NULL DEFAULT (${timestamp}), UNIQUE(collection_id,source_version))`,
  `CREATE INDEX IF NOT EXISTS job_posting_next ON job_posting_outbox(collection_id,seq)`,
  ...['job_evidence', 'job_evidence_links'].flatMap((table) =>
    ['DELETE', 'UPDATE'].map(
      (op) =>
        `CREATE TRIGGER IF NOT EXISTS ${table}_no_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only evidence'); END`,
    ),
  ),
  ...triggers,
]
const initialized = new WeakSet<Client>()
export async function ensureEvidence(db: Client) {
  if (initialized.has(db)) return
  await db.batch(schema, 'write')
  initialized.add(db)
}
export async function enqueueCurrent(db: Client, id?: string) {
  return db.execute({
    sql: `${queue} SELECT c.id,c.version,'tracker_inventory',${payload('c')}
    FROM job_collection c WHERE ${full('c')} AND ${id ? 'c.id=?' : `NOT EXISTS (SELECT 1 FROM job_evidence e WHERE e.collection_id=c.id)`}
    ON CONFLICT DO NOTHING`,
    args: id ? [id] : [],
  })
}
