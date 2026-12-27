const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  ts = require('typescript')
const { createClient } = require('@libsql/client')
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'receipt-test-'))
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
const origin = 'https://example.test',
  base = origin + '/api/jobs/receipts'
const schema = load('@/lib/jobsDb')
mocks['@/lib/jobsDb'] = { getJobsDb: async () => db }
const api = load('@/app/api/jobs/receipts/route'),
  crypto = require('node:crypto')
const call = (q = '', b, headers = {}) => {
  const method = b ? 'POST' : 'GET'
  return api[method](
    new Request(base + '?application_id=1' + q, {
      method,
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(b),
    }),
  )
}
const ok = async (q, b) => {
  const r = await call(q, b)
  const v = await r.json()
  assert.equal(r.status, 200, JSON.stringify(v))
  assert.match(r.headers.get('cache-control'), /no-store/)
  return v
}
const select = async (sql) => (await db.execute(sql)).rows
const count = async (table) => (await select('SELECT count(*) n FROM ' + table))[0].n
const c = crypto.randomUUID(),
  cap = crypto.randomUUID(),
  other = crypto.randomUUID()
const setApp = async (n, status, collection = null) =>
  db.execute({
    sql: `INSERT INTO job_applications(id,company,role,date,status,collection_id) VALUES(?,'Example','Engineer','2026-01-01',?,?)`,
    args: [n, status, collection],
  })
const capture = async (id, document, app = null) => {
  const fp = crypto
    .createHash('sha256')
    .update(
      JSON.stringify(document, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      ),
    )
    .digest('hex')
  await db.execute({
    sql: `INSERT INTO job_form_captures(id,capture_session_id,revision,collection_id,application_id,state,captured_at,recorded_at,actor,document_json,content_hash) VALUES(?,?,1,?,?,'submitted_snapshot','2026-01-01','2026-01-01','fixture',?,?)`,
    args: [id, id, c, app, JSON.stringify(document), fp],
  })
}
test('receipts: frozen originals, explicit proof and field selection, isolation, append-only retry and recovery', async (t) => {
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  process.env.ALLOWED_EMAILS = 'owner@example.test'
  process.env.VERCEL_ENV = 'production'
  delete process.env.JOBS_EVIDENCE_R2
  assert.equal((await call()).status, 401)
  session = { user: { email: 'guest@example.test' } }
  assert.equal((await call()).status, 403)
  session.user.email = 'owner@example.test'
  assert.equal((await call()).status, 503)
  process.env.JOBS_EVIDENCE_R2 = JSON.stringify({
    account: 'd'.repeat(32),
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  })
  assert.equal((await call('', undefined, { authorization: 'Bearer fixture' })).status, 403)
  assert.equal((await call('', {}, { origin: 'https://other.test' })).status, 403)
  await schema.ensureJobsSchema(db)
  await load('@/lib/jobCollectionSchema').ensureCollectionSchema(db)
  await load('@/lib/jobWorkflowSchema').ensureWorkflowSchema(db)
  await db.executeMultiple(fs.readFileSync(path.join(__dirname, '../scripts/job-routing-v1/up.sql'), 'utf8'))
  await load('@/lib/jobEvidenceSchema').ensureEvidence(db)
  await setApp(1, 'submitted')
  await db.execute({
    sql: `INSERT INTO job_collection(id,identity_key,source,source_url,application_ids_json) VALUES(?,?,'board','https://example.test/','[1]')`,
    args: [c, c],
  })
  assert.equal((await ok('')).origin_at, null)
  await setApp(2, 'blocked')
  await setApp(3, 'submitted')
  assert.equal(await count('job_receipt_origins'), 1)
  assert.equal((await api.GET(new Request(base + '?application_id=2'))).status, 404)
  await db.execute("UPDATE job_applications SET status='submitted' WHERE id=2")
  await db.execute("UPDATE job_applications SET company='Changed' WHERE id=2")
  assert.equal(await count('job_receipt_origins'), 2)
  assert.equal(
    JSON.parse((await select('SELECT header FROM job_receipt_origins WHERE application_id=2'))[0].header)
      .company,
    'Example',
  )
  await db.execute({
    sql: 'UPDATE job_applications SET confirmation_kind=?,confirmed_at=?,confirmation_json=? WHERE id=3',
    args: [
      'ats_receipt',
      '2026-01-01T10:00:00Z',
      JSON.stringify({ confirmed: true, evidence: [{ kind: 'receipt' }] }),
    ],
  })
  const proof3 = await (await api.GET(new Request(base + '?application_id=3'))).json()
  assert.equal(proof3.workflow, 'ats_receipt')
  assert.equal(proof3.origin_at != null, true)
  const doc = {
    submitted: false,
    observation_scope: 'filled',
    pages: [
      {
        fields: [
          { label: 'Why?', type: 'textarea', answer: '  Exact\nanswer. ' },
          { label: 'Veteran status', answer: 'restricted response' },
          { label: 'Checkbox', answer: false },
          { label: 'Preferences', answer: ['A', 'B'] },
          { label: 'Password', answer: 'omit' },
          { label: 'Unverified answer', answer: 'Never select this' },
        ],
      },
    ],
  }
  await capture(cap, doc)
  await capture(other, doc, 2)
  const preview = await ok('')
  assert.equal(preview.captures.length, 1)
  assert.equal(preview.captures[0].stage, 'filled')
  assert.equal(preview.history.length, 0)
  assert.equal(preview.workflow, null)
  assert.ok(!JSON.stringify(preview).includes('Exact'))
  const reviewed = await ok('&capture=' + cap)
  assert.deepEqual(
    reviewed.fields.map((f) => f.index),
    [0, 2, 3, 5],
  )
  assert.equal((await call('&capture=' + other)).status, 409)
  const b = {
    application_id: 1,
    base_revision: 0,
    source: preview.source,
    confirmation: { kind: 'ats_receipt', note: 'verified success page' },
    answers: {
      coverage: 'partial',
      basis: 'user_confirmed',
      note: 'confirmed selected fields',
      manual: [],
      selections: [{ id: cap, indices: [0, 2, 3] }],
    },
  }
  const send = async (patch) => (await call('', { ...b, ...patch })).status
  assert.equal(await send({ confirmation: { kind: 'workflow', note: '' } }), 400)
  assert.equal(await send({ answers: { ...b.answers, basis: null } }), 400)
  assert.equal(await send({ answers: { ...b.answers, selections: [{ id: cap, indices: [1] }] } }), 400)
  assert.equal(await send({ answers: { ...b.answers, selections: [{ id: other, indices: [0] }] } }), 409)
  assert.equal(
    await send({ answers: { ...b.answers, manual: [{ question: 'Disability', answer: 'omit' }] } }),
    400,
  )
  assert.equal(await send({ answers: { ...b.answers, coverage: 'unknown' } }), 400)
  assert.equal(await send({ resume_id: crypto.randomUUID() }), 400)
  unavailable = true
  assert.equal(await send({}), 503)
  assert.equal(await count('job_receipt_versions'), 0)
  unavailable = false
  const saved = await ok('', b)
  assert.equal(saved.record.answer_count, 3)
  assert.equal(saved.created, true)
  assert.equal((await ok('', b)).created, false)
  const v1 = await ok('&revision=1')
  assert.ok(!JSON.stringify(v1).includes('Never select this'))
  assert.ok(!JSON.stringify(v1).includes('restricted response'))
  assert.deepEqual(
    v1.answers.captures[0].fields.map((f) => f.answer),
    ['  Exact\nanswer. ', false, ['A', 'B']],
  )
  assert.equal(v1.gaps.length, 4)
  assert.equal((await api.GET(new Request(base + '?application_id=2&revision=1'))).status, 404)
  assert.equal(await send({ confirmation: { kind: 'user_confirmed', note: 'changed' } }), 409)
  for (const kind of ['resume', 'posting']) {
    const post = kind === 'posting',
      key = crypto.randomUUID()
    const bytes = Buffer.from(kind),
      sha = crypto.createHash('sha256').update(bytes).digest('hex')
    objects.set('v1/' + kind + '/' + sha + (post ? '.json' : '.pdf'), bytes)
    await db.execute({
      sql: `INSERT INTO job_evidence(id,kind,sha256,content_hash,name,bytes,collection_id,revision,source_version,provenance) VALUES(?,?,?,?,?,10,?,?,?,'fixture')`,
      args: [key, kind, sha, 'hash', kind, post ? c : null, post ? 1 : null, post ? 1 : null],
    })
    await load('@/lib/jobEvidence').link(db, {
      application_id: 1,
      evidence_id: key,
      basis: 'receipt',
      note: 'fixture',
    })
  }
  assert.equal(await send({ base_revision: 1 }), 409)
  const changed = await ok('')
  assert.equal(changed.pins.length, 2)
  const next = {
    ...b,
    source: changed.source,
    base_revision: 1,
    answers: { ...b.answers, manual: [{ question: 'Role?', answer: 'Engineer' }] },
  }
  const resumeKey = [...objects.keys()].find((k) => k.startsWith('v1/resume/'))
  const pdf = objects.get(resumeKey)
  objects.delete(resumeKey)
  assert.equal(await send(next), 503)
  assert.equal(await count('job_receipt_versions'), 1)
  objects.set(resumeKey, pdf)
  const v2 = await ok('', next)
  assert.equal(v2.record.revision, 2)
  assert.ok(v2.record.resume_id && v2.record.posting_id)
  assert.equal((await ok('&revision=2')).answers.count, 4)
  assert.deepEqual(await ok('&revision=1'), v1)
  assert.match((await call('&revision=2&download=1')).headers.get('content-disposition'), /attachment/)
  await assert.rejects(db.execute('DELETE FROM job_receipt_versions'))
  await assert.rejects(db.execute("UPDATE job_receipt_origins SET header='{}'"))
  await db.execute(`UPDATE job_form_captures SET document_json='{}' WHERE id='${cap}'`)
  assert.equal((await call('&capture=' + cap)).status, 409)
  objects.set(`v1/receipt/${saved.record.sha256}.json`, Buffer.from('bad'))
  assert.equal((await call('&revision=1')).status, 503)
  assert.equal(await count('job_applications'), 3)
  assert.equal((await select('PRAGMA foreign_key_check')).length, 0)
})
