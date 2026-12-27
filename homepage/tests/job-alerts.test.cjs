const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  ts = require('typescript')
const { createClient } = require('@libsql/client')
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'alert-test-'))
const db = createClient({ url: 'file:' + path.join(dir, 'db.sqlite') })
const objects = new Map(),
  cache = new Map()
let session,
  unavailable = false,
  conflicts = 0
const sdk = require('@aws-sdk/client-s3')
class Client {
  async send(cmd) {
    const { Key, Bucket, IfNoneMatch, Body } = cmd.input
    assert.equal(Bucket, 'job-tracker-evidence')
    if (unavailable) throw Error('private diagnostic')
    if (cmd instanceof sdk.PutObjectCommand) {
      assert.equal(IfNoneMatch, '*')
      if (objects.has(Key)) {
        conflicts++
        throw { $metadata: { httpStatusCode: 412 } }
      }
      objects.set(Key, Body)
      return {}
    }
    if (cmd instanceof sdk.DeleteObjectCommand) {
      assert.match(Key, /^v1\/alert-trace\//)
      objects.delete(Key)
      return {}
    }
    assert.ok(cmd instanceof sdk.GetObjectCommand)
    return { Body: { transformToByteArray: async () => objects.get(Key) } }
  }
}
const mocks = {
  '@/auth': { auth: async () => session },
  '@/lib/secrets': { getSecret: async () => undefined },
  '@aws-sdk/client-s3': { ...sdk, S3Client: Client },
}
function load(name) {
  if (mocks[name]) return mocks[name]
  if (!name.startsWith('@/') && !name.startsWith('.')) return require(name)
  const file = path.resolve(__dirname, '../src', name.startsWith('.') ? 'lib/' + name : name.slice(2)) + '.ts'
  if (!cache.has(file)) {
    const exports = {}
    const src = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    new Function('exports', 'require', src)(exports, load)
    cache.set(file, exports)
  }
  return cache.get(file)
}
const origin = 'https://example.test'
const crypto = require('node:crypto')
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex')
mocks['@/lib/jobsDb'] = { getJobsDb: async () => db }
const owner = load('@/app/api/jobs/alerts/route'),
  api = load('@/app/api/alert-ingest/route'),
  personal = 'a'.repeat(64),
  rit = 'b'.repeat(64)
const run = (route, body, token, site = origin) => {
  const method = body ? 'POST' : 'GET'
  return route[method](
    new Request(origin + '/api/' + (route === owner ? 'jobs/alerts' : 'alert-ingest'), {
      method,
      headers: {
        origin: site,
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    }),
  )
}
const msg = (i, provider = 'jobright', ids = ['1'.repeat(24), '2'.repeat(24)], error) => {
  const p = {
    provider,
    cards: ids.map((id) => ({ id, company: 'Example', role: 'Engineer', location: 'Chicago, IL' })),
    ...(error ? { error } : {}),
    version: 'alerts-1.0.0',
    message: String(i).padStart(16, '0'),
    received: '2026-12-24T10:00:00.000Z',
  }
  return { ...p, digest: sha(JSON.stringify(p)) }
}
const post = async (body, token = personal) => {
  const r = await run(api, body, token)
  assert.equal(r.status, 200)
  return r.json()
}
const count = async (table) => (await db.execute('SELECT count(*) n FROM ' + table)).rows[0].n
const register = (mailbox, t) => run(owner, { action: 'register', mailbox, fingerprint: sha(t) })
test('ingestion routes: scoped mailboxes, stable aliases, atomic readback and replay, privacy and archiving', async (t) => {
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  process.env.VERCEL_ENV = 'production'
  process.env.ALLOWED_EMAILS = 'owner@example.test'
  process.env.JOBS_EVIDENCE_R2 = JSON.stringify({
    account: 'd'.repeat(32),
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  })
  await load('@/lib/jobCollectionSchema').ensureCollectionSchema(db)
  await db.execute('CREATE TABLE job_applications(id INTEGER PRIMARY KEY)')
  const alias = '1'.repeat(24)
  await db.execute({
    sql: `INSERT INTO job_collection(id,identity_key,source,source_url,sources_json,status,archived_at) VALUES(?,?,?,?,?,'blocked','2026-01-01')`,
    args: [
      crypto.randomUUID(),
      'legacy',
      'other',
      'https://example.test',
      JSON.stringify([{ source: 'Jobright', source_url: 'https://jobright.ai/jobs/info/' + alias + '?x=1' }]),
    ],
  })
  assert.equal((await run(owner)).status, 401)
  session = { user: { email: 'owner@example.test' } }
  assert.equal((await run(owner, {}, undefined, 'https://other.test')).status, 403)
  assert.equal((await run(owner, undefined, personal)).status, 403)
  assert.equal((await register('personal', personal)).status, 200)
  assert.equal((await register('rit', rit)).status, 200)
  assert.equal((await register('personal', '9'.repeat(64))).status, 409)
  const m = msg(1)
  assert.equal((await run(api, m, rit)).status, 403)
  assert.equal((await run(api, m, '0'.repeat(64))).status, 401)
  assert.equal((await run(api, { ...m, status: 'submitted' }, personal)).status, 400)
  const preview = await (await run(owner, { action: 'preview', mailbox: 'personal', packet: m })).json()
  assert.equal(preview.matched, 1)
  assert.equal(await count('job_collection'), 1)
  assert.equal(await count('job_alert_messages'), 0)
  const first = await post(m)
  assert.equal(first.status, 'review')
  assert.equal(first.created, 1)
  assert.equal(first.records.length, 2)
  assert.equal((await post(m)).created, 0)
  assert.equal((await post(msg(2))).created, 0)
  assert.equal(await count('job_collection'), 2)
  assert.equal((await run(api, { ack: m.message, digest: m.digest }, personal)).status, 409)
  assert.equal((await run(api, msg(1, 'jobright', ['3'.repeat(24)]), personal)).status, 409)
  const old = (await db.execute("SELECT status,archived_at FROM job_collection WHERE identity_key='legacy'"))
    .rows[0]
  assert.equal(old.status, 'blocked')
  assert.equal(old.archived_at, '2026-01-01')
  const li = await post(msg(3, 'linkedin', ['12345678']))
  assert.equal(li.status, 'review')
  assert.equal(li.records[0].resolved, false)
  const hs = msg(4, 'handshake', ['98765432', '98765432'])
  const res = await post(hs, rit)
  assert.equal(res.status, 'ready')
  assert.equal(res.created, 1)
  assert.equal(res.records[0].collection_id, res.records[1].collection_id)
  assert.equal((await post({ ack: hs.message, digest: hs.digest }, rit)).ok, true)
  assert.equal((await post(msg(5, 'jobright', [], 'card_count'))).status, 'error')
  assert.ok(objects.size > 0)
  await db.execute(
    "CREATE TRIGGER fail_test BEFORE INSERT ON job_alert_messages BEGIN SELECT RAISE(ABORT,'forced');END",
  )
  const before = await count('job_collection'),
    bad = msg(6, 'jobright', ['4'.repeat(24), '5'.repeat(24)])
  assert.equal((await run(api, bad, personal)).status, 503)
  assert.equal(await count('job_collection'), before)
  await db.execute('DROP TRIGGER fail_test')
  assert.equal((await post(bad)).created, 2)
  await db.execute("UPDATE job_alert_traces SET expires='2000-01-01'")
  await post({ heartbeat: true, stats: { examined: 1, recognized: 1, archived: 0, held: 1, errors: 0 } })
  assert.equal(objects.size, 0)
  const admin = await (await run(owner)).json()
  assert.equal(admin.clients.length, 2)
  assert.ok(!JSON.stringify(admin).includes(sha(rit)))
  assert.equal(await count('job_applications'), 0)
  assert.equal((await db.execute('PRAGMA foreign_key_check')).rows.length, 0)
  await run(owner, { action: 'pause', mailbox: 'personal' })
  assert.equal((await run(api, m, personal)).status, 401)
})
