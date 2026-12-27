import type { Client } from '@libsql/client'
const ready = new WeakSet<Client>()
// One indexed lookup per batch. Keep known native IDs and clean URLs, including aliases.
const keys = (where: string) => `INSERT INTO job_alert_keys(k,collection_id)
WITH entries AS (
 SELECT id,identity_key AS identity,lower(source) AS src,source_job_id AS native,source_url AS url FROM job_collection ${where}
 UNION ALL SELECT c.id,json_extract(j.value,'$.identity_key'),lower(json_extract(j.value,'$.source')),json_extract(j.value,'$.source_job_id'),json_extract(j.value,'$.source_url') FROM job_collection c,json_each(c.sources_json) j WHERE j.type='object' ${where ? 'AND c.id=NEW.id' : ''}
), aliases AS (
 SELECT id,identity AS k FROM entries
 UNION ALL SELECT id,src||':'||native FROM entries WHERE src IN ('jobright','linkedin','handshake')
 UNION ALL SELECT id,url FROM entries WHERE url LIKE 'https://%')
SELECT DISTINCT lower(rtrim(substr(k,1,instr(k||'?','?')-1),'/')),id FROM aliases WHERE k IS NOT NULL AND (k LIKE 'jobright:%' OR k LIKE 'handshake:%' OR k LIKE 'linkedin:%' OR k LIKE 'https://jobright.ai/jobs/info/%' OR k LIKE 'https://%.joinhandshake.com/job-search/%' OR k LIKE 'https://www.linkedin.com/jobs/view/%') ON CONFLICT DO NOTHING`
const ddl = [
  `CREATE TABLE IF NOT EXISTS job_alert_clients(mailbox TEXT PRIMARY KEY CHECK(mailbox IN ('personal','rit')),fingerprint TEXT UNIQUE NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,heartbeat TEXT,stats TEXT)`,
  `CREATE TABLE IF NOT EXISTS job_alert_keys(k TEXT NOT NULL,collection_id TEXT NOT NULL REFERENCES job_collection(id) ON DELETE CASCADE,PRIMARY KEY(k,collection_id))`,
  `CREATE INDEX IF NOT EXISTS job_alert_reverse ON job_alert_keys(collection_id)`,
  `CREATE TABLE IF NOT EXISTS job_alert_messages(mailbox TEXT NOT NULL,message TEXT NOT NULL,provider TEXT NOT NULL,version TEXT NOT NULL,digest TEXT NOT NULL,received TEXT NOT NULL,processed TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('ready','review','error','archived')),reason TEXT,card_count INTEGER NOT NULL,created_count INTEGER NOT NULL,records TEXT NOT NULL CHECK(json_valid(records)),archived TEXT,PRIMARY KEY(mailbox,message))`,
  `CREATE INDEX IF NOT EXISTS job_alert_recent ON job_alert_messages(processed DESC)`,
  `CREATE INDEX IF NOT EXISTS job_alert_state ON job_alert_messages(status,processed DESC)`,
  `CREATE TABLE IF NOT EXISTS job_alert_traces(sha TEXT PRIMARY KEY,expires TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS job_alert_expiry ON job_alert_traces(expires)`,
  ...['INSERT', 'UPDATE OF source,source_job_id,source_url,identity_key,sources_json'].map(
    (op, i) =>
      `CREATE TRIGGER IF NOT EXISTS job_alert_refresh_${i} AFTER ${op} ON job_collection BEGIN DELETE FROM job_alert_keys WHERE collection_id=NEW.id; ${keys('WHERE id=NEW.id')}; END`,
  ),
]
export async function ensureAlerts(db: Client) {
  if (ready.has(db)) return
  const installed = await db.execute(
    "SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name IN ('job_alert_refresh_0','job_alert_refresh_1')",
  )
  if (Number(installed.rows[0].n) !== 2)
    await db.batch([...ddl, 'DELETE FROM job_alert_keys', keys('')], 'write')
  ready.add(db)
}
