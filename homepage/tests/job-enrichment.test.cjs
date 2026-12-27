const test = require('node:test')
const assert = require('node:assert/strict')
const { planInvestigations } = require('../src/lib/enrichment/planner.ts')

function lead(id, overrides = {}) {
  return {
    id, requisition: null, applicationIds: [], conflict: false, activeAttempt: false,
    availability: 'unknown', description: 'missing', verifiedCurrent: false,
    closureNotice: false, locationKnown: false, postedAt: null, supportedDirect: false,
    boardKey: null, promising: true, ...overrides,
  }
}
function plan(queue, overrides = {}) {
  return planInvestigations({
    nowMs: 0, profileVersion: 'p', rubricVersion: 'r',
    related: [], applications: [], queue, ...overrides,
  })
}
const app = { id: 1, collectionId: 'a', status: 'rejected', confirmedSubmission: true }
const one = (opts, extra) => plan([lead('a', opts)], extra).decisions[0]

test('both link directions survive status changes, partial histories and drafts', () => {
  for (const status of [null, '', 'submitted', 'applied', 'interview', 'rejected', 'draft', 'blocked', 'other']) {
    for (const collectionId of ['a', null]) {
      for (const confirmedSubmission of [true, false]) {
        const applications = [{ ...app, status, collectionId, confirmedSubmission }]
        const d = one({ applicationIds: collectionId ? [] : [1] }, { applications })
        assert.deepEqual(d.linkedApplicationIds, [1])
        assert.equal(d.action, confirmedSubmission ? 'suppress-duplicate' : 'review-history')
      }
    }
  }
})

test('off-queue reverse owners, dangling references and conflicting IDs require review', () => {
  const related = [lead('b', { applicationIds: [1] })]
  for (const collectionId of ['a', null, 'b']) {
    assert.equal(one({ applicationIds: [1] }, {
      related, applications: [{ ...app, collectionId }],
    }).action, 'review-identity')
  }
  assert.equal(one({ applicationIds: [9] }).action, 'review-identity')
  assert.equal(one({ conflict: true, supportedDirect: true }).action, 'review-identity')
})

test('verified aliases share history and protect active attempts without merging rows', () => {
  const a = lead('a', { requisition: 'org:req:1', activeAttempt: true })
  const b = lead('b', { requisition: a.requisition })
  assert.equal(plan([b], { related: [a] }).decisions[0].action, 'resume')
  const result = plan([a, b], { applications: [app] })
  assert.deepEqual(result.decisions.map(d => [d.id, d.action, d.activeAttempt]),
    [['a', 'suppress-duplicate', true], ['b', 'suppress-duplicate', true]])
})

test('reuse requires current open evidence and closure overrides structured data', () => {
  const complete = { verifiedCurrent: true, description: 'full', availability: 'open', supportedDirect: true }
  assert.equal(one(complete).action, 'reuse')
  for (const change of [{ verifiedCurrent: false }, { description: 'partial' }, { availability: 'unknown' }])
    assert.equal(one({ ...complete, ...change }).action, 'check-direct')
  for (const change of [{ closureNotice: true }, { availability: 'expired' }])
    assert.equal(one({ ...complete, ...change }).action, 'review-closure')
})

test('shared boards preserve distinct IDs across matching titles, cities and different locations', () => {
  const common = { company: 'Example', role: 'Engineer', location: 'A', boardKey: 'board' }
  const queue = [
    lead('c', common), lead('b', common), lead('a', { ...common, location: 'B', promising: false }),
    lead('d', { ...common, supportedDirect: true, postedAt: '2000-01-01' }),
    lead('e', { ...common, conflict: true }), lead('f', { promising: false, firstSeenAt: '2026-01-01' }),
  ]
  const result = plan(queue)
  assert.deepEqual(result.boardTasks, [{ boardKey: 'board', targets: ['a', 'b', 'c'] }])
  assert.deepEqual(result.decisions.map(d => [d.id, d.band, d.tied]),
    [['d', 2, false], ['b', 3, true], ['c', 3, true], ['a', 4, false], ['e', null, false], ['f', null, false]])
  assert.equal(result.decisions.at(-1).outcome, 'deferred')
  assert.ok(result.decisions.at(-1).gaps.includes('publication-date'))
  assert.deepEqual(plan(queue.reverse()), result)
})

test('stable replay ignores unrelated metadata and input order and respects versions and UTC day', () => {
  const apps = [app, { ...app, id: 2 }]
  const row = Object.freeze(lead('a', { applicationIds: Object.freeze([2, 1]), priority: 1 }))
  const result = plan([row], { applications: apps })
  assert.deepEqual(plan([{ ...row, priority: 9, applicationIds: [1, 2] }],
    { applications: [...apps].reverse(), nowMs: 86399999 }), result)
  for (const change of [{ nowMs: 86400000 }, { profileVersion: 'q' }, { rubricVersion: 's' }])
    assert.notEqual(one({}, change).inputHash, one({}).inputHash)
  assert.notEqual(one({}).inputHash, one({}, { applications: apps }).inputHash)
  assert.throws(() => plan([row, row]), /duplicate/)
  assert.deepEqual(plan([]).decisions, [])
})

test('mixed queue accounts for every ID and preserves priorities on replay', () => {
  const queue = Array.from({ length: 512 }, (_, i) => lead(String(i), {
    priority: { lane: 'manual', rank: i },
    supportedDirect: i % 3 === 0, promising: i % 2 === 0,
    activeAttempt: i % 7 === 0, conflict: i % 11 === 0,
    boardKey: i % 5 === 0 ? 'board' : null,
  }))
  const before = structuredClone(queue)
  const result = plan(queue)
  assert.deepEqual(queue, before)
  assert.deepEqual(result.decisions.map(d => d.id).sort(), queue.map(row => row.id).sort())
  assert.deepEqual(plan([...queue].reverse()), result)
  for (const task of result.boardTasks) {
    assert.deepEqual(task.targets, result.decisions.filter(d => d.action === 'check-board')
      .map(d => d.id).sort())
  }
})

test('incomplete snapshots fail and alias conflicts precede claims and submissions', () => {
  assert.throws(() => one({}, { applications: [{ ...app, collectionId: 'absent' }] }),
    /Missing application owner/)
  const a = lead('a', { requisition: 'org:r', activeAttempt: true })
  const b = lead('b', { requisition: a.requisition, conflict: true })
  const d = plan([a], { related: [b] }).decisions[0]
  assert.equal(d.action, 'review-identity')
  assert.equal(d.activeAttempt, true)
  assert.equal(d.confidence, 'conflicting')
  const shared = plan([a, { ...b, conflict: false, applicationIds: [1] }], { applications: [app] })
  assert.deepEqual(shared.decisions.map(x => x.action), ['review-identity', 'review-identity'])
})

test('posting confidence and gaps are independent of duplicate suppression', () => {
  assert.deepEqual(one({}).gaps,
    ['verification', 'description', 'availability', 'location', 'publication-date', 'identity'])
  assert.equal(one({}).confidence, 'incomplete')
  const verified = { verifiedCurrent: true, description: 'full', availability: 'open',
    locationKnown: true, postedAt: '2026-01-01', requisition: 'org:r' }
  const d = one(verified, { applications: [app] })
  assert.equal(d.action, 'suppress-duplicate')
  assert.equal(d.confidence, 'verified')
  assert.deepEqual(d.gaps, [])
  assert.equal(one({ ...verified, closureNotice: true }).confidence, 'conflicting')
})

test('fingerprint reflects each evidence, routing and history signal', () => {
  const changes = { requisition: 'org:r', availability: 'open', closureNotice: true,
    description: 'partial', verifiedCurrent: true, postedAt: '2025-01-01', locationKnown: true,
    supportedDirect: true, boardKey: 'board', promising: false, activeAttempt: true,
    conflict: true, applicationIds: [1] }
  for (const [key, value] of Object.entries(changes))
    assert.notEqual(one({ [key]: value }).inputHash, one({}).inputHash, key)
  for (const change of [{ status: 'other' }, { confirmedSubmission: false }])
    assert.notEqual(one({}, { applications: [{ ...app, ...change }] }).inputHash,
      one({}, { applications: [app] }).inputHash)
})
