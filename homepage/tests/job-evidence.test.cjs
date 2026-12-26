const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  ts = require('typescript')
const { createClient } = require('@libsql/client')
const db = createClient({ url: 'file::memory:' })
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
    assert.ok(cmd instanceof sdk.GetObjectCommand)
    return { Body: { transformToByteArray: async () => objects.get(Key) } }
  }
}
const mocks = {
  '@/auth': { auth: async () => session },
  '@/lib/jobsDb': { getJobsDb: async () => db },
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
const api = load('@/app/api/jobs/evidence/route'),
  lib = load('@/lib/jobEvidence'),
  storage = load('@/lib/jobEvidenceStorage')
const base = 'https://example.test',
  url = base + '/api/jobs/evidence'
const call = (b, q = '', headers = {}) => {
  const form = b instanceof FormData
  const method = b ? 'POST' : 'GET'
  return api[method](
    new Request(url + q, {
      method,
      headers: { origin: base, ...(form ? {} : { 'content-type': 'application/json' }), ...headers },
      body: form ? b : JSON.stringify(b),
    }),
  )
}
async function ok(b, q) {
  const r = await call(b, q)
  const value = await r.json()
  assert.equal(r.status, 200, JSON.stringify(value))
  return value
}
const id = crypto.randomUUID(),
  other = crypto.randomUUID()
const file = (name = 'A.pdf', v = 'A') =>
  new File(
    [
      `%PDF-1.4\n1 0 obj\n(${v})\nendobj\nxref\n0 1\n0000000000 65535 f\ntrailer\n<<>>\nstartxref\n${27 + v.length}\n%%EOF`,
    ],
    name,
    { type: 'application/pdf' },
  )
function upload(f) {
  const form = new FormData()
  form.set('file', f)
  return form
}
test('private archive: auth, durable captures, retry, version pinning and compatibility', async (t) => {
  t.after(() => db.close())
  process.env.ALLOWED_EMAILS = 'owner@example.test'
  process.env.VERCEL_ENV = 'production'
  delete process.env.JOBS_EVIDENCE_R2
  assert.equal((await call()).status, 401)
  session = { user: { email: 'guest@example.test' } }
  assert.equal((await call()).status, 403)
  session.user.email = 'owner@example.test'
  assert.equal((await call()).status, 503)
  process.env.JOBS_EVIDENCE_R2 = JSON.stringify({
    account: 'a'.repeat(32),
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  })
  process.env.VERCEL_ENV = 'preview'
  assert.equal((await call()).status, 503)
  process.env.VERCEL_ENV = 'production'
  assert.equal((await call({ action: 'seed' }, '', { origin: 'https://other.test' })).status, 403)
  assert.equal((await call(undefined, '', { authorization: 'Bearer test' })).status, 403)
  await db.execute('CREATE TABLE job_applications(id INTEGER PRIMARY KEY,collection_id TEXT,status TEXT)')
  await load('@/lib/jobCollectionSchema').ensureCollectionSchema(db)
  const add = (key, status) =>
    db.execute({
      sql: `INSERT INTO job_collection(id,identity_key,company,role,source,source_url,description_status,description) VALUES(?,?,'Co','Dev','Board','https://example.test/',?,'One two')`,
      args: [key, key, status],
    })
  await add(id, 'full')
  await add(other, 'partial')
  await db.execute({
    sql: "INSERT INTO job_applications VALUES (1,?,'submitted'),(2,?,'submitted'),(3,?,'blocked')",
    args: [id, other, id],
  })
  assert.equal((await ok()).pending, 0)
  assert.equal((await ok({ action: 'seed' })).queued, 1)
  const drain = () => ok({ action: 'drain' })
  unavailable = true
  assert.equal((await drain()).failed, 1)
  assert.equal((await ok()).pending, 1)
  const edit = (changes) =>
    db.execute({ sql: `UPDATE job_collection SET ${changes},version=version+1 WHERE id=?`, args: [id] })
  await edit("description='One    two'")
  await edit("description='Three'")
  await edit("availability='expired'")
  assert.equal((await ok()).pending, 3)
  unavailable = false
  await Promise.all([drain(), drain()])
  assert.equal((await ok()).pending, 2)
  assert.equal((await drain()).created, 0)
  assert.equal((await drain()).created, 1)
  await edit("description='One two'")
  assert.equal((await drain()).created, 1)
  const inv = await ok(undefined, '?application_id=1')
  assert.equal(inv.postings.length, 3)
  assert.equal(inv.links.length, 0)
  assert.deepEqual(
    inv.postings.map((x) => x.revision),
    [3, 2, 1],
  )
  assert.equal((await ok({ action: 'snapshot', collection_id: id })).created, 0)
  assert.equal((await ok({ action: 'seed' })).queued, 0)
  const post = inv.postings[2].id
  assert.equal((await (await call(undefined, '?download=' + post)).json()).posting.description, 'One two')
  await assert.rejects(db.execute('DELETE FROM job_evidence'))
  await assert.rejects(db.execute("UPDATE job_evidence SET name='changed'"))
  const attach = (evidence_id, application_id, basis = 'receipt') => ({
    action: 'link',
    application_id,
    evidence_id,
    basis,
    note: 'fixture verification',
  })
  assert.equal((await call(attach(post, 2))).status, 409)
  assert.equal((await call(attach(post, 1, 'planned'))).status, 400)
  await ok(attach(post, 1))
  await ok(attach(post, 1))
  assert.equal((await call(attach(inv.postings[0].id, 1))).status, 409)
  assert.equal(
    (await call(upload(new File(['%PDF-not-valid'], 'fake.pdf', { type: 'application/pdf' })))).status,
    400,
  )
  assert.equal((await call(upload(file('a.txt')))).status, 400)
  await assert.rejects(
    lib.saveResume(
      db,
      storage.archive(),
      new File([new Uint8Array(lib.maxPdf + 1)], 'a.pdf', { type: 'application/pdf' }),
    ),
  )
  const [a, b] = await Promise.all([ok(upload(file())), ok(upload(file('renamed.pdf')))])
  assert.equal(a.record.id, b.record.id)
  assert.notEqual(a.created, b.created)
  assert.ok(conflicts > 0)
  assert.equal((await ok(upload(file('other.pdf')))).created, false)
  const second = await ok(upload(file('A.pdf', 'B')))
  assert.notEqual(a.record.id, second.record.id)
  await ok({ action: 'link', collection_id: id, evidence_id: a.record.id, basis: 'planned', note: 'example' })
  assert.equal((await ok(undefined, '?application_id=1')).links.length, 1)
  assert.equal((await call(attach(a.record.id, 3))).status, 409)
  await ok(attach(a.record.id, 1, 'user_confirmed'))
  assert.equal((await ok(undefined, '?application_id=1')).links.length, 2)
  const download = () => call(undefined, '?download=' + a.record.id)
  const r = await download()
  assert.match(r.headers.get('cache-control'), /no-store/)
  assert.equal(await r.text(), await file().text())
  objects.set(`v1/resume/${a.record.sha256}.pdf`, Buffer.from('broken'))
  assert.equal((await download()).status, 503)
  await add(crypto.randomUUID(), 'full')
  assert.equal((await ok()).pending, 1)
  assert.equal((await db.execute('SELECT * FROM job_applications')).rows.length, 3)
  assert.equal((await db.execute('PRAGMA foreign_key_check')).rows.length, 0)
})
