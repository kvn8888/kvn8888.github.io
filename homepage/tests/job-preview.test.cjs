const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createClient } = require('@libsql/client')
const db = createClient({ url: 'file::memory:' })
let session,
  calls = 0,
  closes = 0,
  corrupt = false
const modules = {
  '@/auth': { auth: async () => session },
  '@libsql/client': {
    createClient: ({ authToken }) => {
      assert.equal(authToken, 'readonly')
      return {
        close() {
          closes++
        },
        async execute(sql) {
          calls++
          const result = await db.execute(sql)
          if (corrupt) result.rows.shift()
          return result
        },
      }
    },
  },
  zod: require('zod'),
  'node:crypto': require('node:crypto'),
}
function load(name) {
  if (modules[name]) return modules[name]
  const file = path.resolve(__dirname, '../src', name.slice(2) + '.ts')
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  new Function('exports', 'require', js)(exports, load)
  return (modules[name] = exports)
}
const { GET } = load('@/app/api/jobs/investigation-preview/route')
const request = (headers = {}) =>
  GET(new Request('https://example.test/api/jobs/investigation-preview', { headers }))
process.env.ALLOWED_EMAILS = 'owner@example.test'
process.env.JOBS_TURSO_DATABASE_URL = 'libsql://example.test'
delete process.env.JOBS_TURSO_READ_ONLY_TOKEN

test('preview rejects anonymous, invited and bearer callers before database access', async () => {
  assert.equal((await request()).status, 401)
  session = { user: { email: 'guest@example.test' } }
  assert.equal((await request()).status, 403)
  session.user.email = 'OWNER@example.test'
  assert.equal((await request({ authorization: 'Bearer test' })).status, 403)
  assert.equal((await request()).status, 503)
  assert.equal(calls, 0)
})

test('one query, no writes, conservative gates, consistent membership and no application payloads', async () => {
  process.env.JOBS_TURSO_READ_ONLY_TOKEN = 'readonly'
  session = { user: { email: 'owner@example.test' } }
  await db.executeMultiple(`
    CREATE TABLE job_collection(id TEXT PRIMARY KEY, company TEXT DEFAULT 'Co', role TEXT DEFAULT 'Engineer',
      application_ids_json TEXT DEFAULT '[]', application_url TEXT, source_url TEXT, first_seen_at TEXT DEFAULT '2026-01-01',
      availability TEXT DEFAULT 'unknown', description_status TEXT DEFAULT 'missing', posted_at TEXT, location TEXT DEFAULT 'X',
      locations_json TEXT DEFAULT '[]', ats_tenant TEXT, resolution_status TEXT DEFAULT 'unresolved', archived INTEGER DEFAULT 0);
    CREATE TABLE job_applications(id INTEGER PRIMARY KEY, collection_id TEXT, status TEXT, confirmed_at TEXT,
      application_url TEXT, company TEXT, role TEXT);
    CREATE TABLE job_blockers(collection_id TEXT, status TEXT, reason_code TEXT, attempt_id TEXT);
    CREATE TABLE job_attempts(id TEXT, collection_id TEXT, state TEXT, outcome TEXT);
    CREATE TABLE job_alert_keys(k TEXT,collection_id TEXT);
    CREATE VIEW job_review_queue_v1 AS SELECT id FROM job_collection WHERE archived=0;
    CREATE VIEW job_collection_routes_v1 AS SELECT id,0 AS ats_conflict,
      CASE WHEN resolution_status='resolved' THEN 'greenhouse' END AS url_ats FROM job_collection;
    INSERT INTO job_collection(id) VALUES ('a'),('b'),('c'),('d'),('e'),('f'),('g'),('h'),('i'),('j'),('old');
    UPDATE job_collection SET archived=1 WHERE id='old';
    UPDATE job_collection SET application_ids_json='[1]' WHERE id IN ('old','a');
    UPDATE job_collection SET source_url='secret-url' WHERE id='b';
    INSERT INTO job_applications VALUES (1,NULL,'submitted',NULL,NULL,NULL,NULL),
      (2,NULL,'applied',NULL,'secret-url','co','engineer'),(3,'c','rejected','2025',NULL,NULL,NULL),
      (4,'d','draft',NULL,NULL,NULL,NULL);
    INSERT INTO job_attempts VALUES ('5','e','running',NULL),('6','f','finished','submission_unknown');
    INSERT INTO job_alert_keys VALUES ('alias','old'),('alias','g');
    INSERT INTO job_blockers VALUES ('h','open','other',NULL);
    UPDATE job_collection SET application_url='https://example.test',resolution_status='resolved' WHERE id='i';
    UPDATE job_collection SET role='New Grad',first_seen_at='2026-02-01' WHERE id='j';
    PRAGMA query_only=ON;
  `)
  const response = await request()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(calls, 1)
  assert.equal(closes, 1)
  const report = await response.json()
  assert.equal(report.total, 10)
  assert.equal(report.gated, 8)
  assert.deepEqual(report.actions, {
    'review-identity': 5,
    'suppress-duplicate': 1,
    'review-history': 1,
    resume: 1,
    'check-direct': 1,
    'find-source': 1,
  })
  assert.deepEqual(
    report.top50.map((r) => r.id),
    ['i', 'j'],
  )
  assert.equal(report.signals.graduate, 1)
  assert.equal(report.baselines.directFirst.overlap, 2)
  assert.doesNotMatch(JSON.stringify(report), /secret-url|linkedApplicationIds|draft/)
  corrupt = true
  assert.equal((await request()).status, 503)
  assert.equal(closes, 2)
  db.close()
})

test('cutoff reports ties and baselines use the same eligible pool', async () => {
  const { investigationPreview } = load('@/lib/enrichment/preview')
  const rows = Array.from({ length: 61 }, (_, i) => {
    const id = String(i).padStart(2, '0')
    return [
      { kind: 'member', id },
      { kind: 'owner', id, ids: [], active: 0, conflict: Number(i === 60) },
      {
        kind: 'lead',
        id,
        company: 'Co',
        role: i >= 50 ? 'Junior' : 'Engineer',
        seen: new Date(i * 1000).toISOString(),
        availability: 'unknown',
        description: 'missing',
        postedAt: null,
        located: 1,
        conflict: 0,
        provider: null,
        tenant: null,
        https: 0,
        resolution: 'unresolved',
      },
    ]
  })
    .flat()
    .map((r) => ({ item: JSON.stringify(r) }))
  const run = () => investigationPreview({ execute: async () => ({ rows }) }, 0)
  const report = await run()
  assert.deepEqual(report.cutoff, { band: 3, selected: 50, available: 60 })
  assert.equal(report.tied, 60)
  assert.equal(report.baselines.discoveryRecency.overlap, 40)
  assert.equal(report.baselines.graduateKeyword.overlap, 40)
  assert.equal(report.baselines.directFirst.overlap, 50)
  rows.reverse()
  assert.deepEqual(await run(), report)
  rows.length = 0
  assert.equal((await run()).cutoff, null)
})
