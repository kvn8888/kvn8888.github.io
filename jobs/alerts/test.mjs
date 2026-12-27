import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { parseAlert, version } from './parser.ts'
import { mayArchive } from './worker.ts'
const sender = 'noreply@jobright.ai',
  subject = 'Acme just posted a 95% match Engineer'
const anchor = (url, body) => `<a href="${url}">${body}</a>`
function job(id) {
  const url = 'https://jobright.ai/jobs/info/' + id + '?tracking=excluded'
  return (
    anchor(url, '') +
    '<b>Acme</b><b>IT · Startup</b><b>95%</b>' +
    anchor(url, 'Engineer') +
    '<b>Chicago, IL</b>' +
    anchor(url, 'APPLY NOW')
  )
}
const digest = (cards) => 'Jobright Instant Alert' + cards + 'View More Opportunities | Unsubscribe'
test('offline parser: stable native IDs, repeat listings, bad templates and no redirects', () => {
  const body = digest(job('a'.repeat(24)) + job('b'.repeat(24)))
  const p = parseAlert(sender, subject, body)
  assert.equal(p.cards.length, 2)
  assert.ok(!JSON.stringify(p).includes('tracking'))
  assert.equal(parseAlert(sender, subject, body.replace('APPLY NOW', 'Apply')).cards.length, 0)
  assert.equal(parseAlert(sender, subject, body.replace('Unsubscribe', '')).error, 'missing_footer')
  assert.equal(parseAlert(sender, 'Re: ' + subject, body), null)
  assert.equal(parseAlert('other@example.test', subject, body), null)
  const url = 'https://www.linkedin.com/comm/jobs/view/123456789/?track=omitted'
  const li = parseAlert(
    'jobalerts-noreply@linkedin.com',
    'Job',
    anchor(url, '') + anchor(url, 'Tech') + '<b>Co · NYC</b>View jobs | Manage job alerts | Unsubscribe',
  )
  assert.equal(li.cards[0].id, '123456789')
  const h = (ids) => {
    const compressed = deflateSync(
      new URLSearchParams({
        l: 'https://rit.joinhandshake.com/job-search/12345678',
        job_ids: JSON.stringify(ids),
      }).toString(),
    ).toString('base64url')
    return parseAlert(
      'handshake@g.joinhandshake.com',
      'Top applicant for tech',
      'Your weekly jobs round-up' +
        anchor(
          'https://email.g.joinhandshake.com/c/' + compressed,
          '<b>Co</b><b>Tech</b><b>Full-Time • NYC</b>',
        ) +
        'View more jobs | Unsubscribe',
    )
  }
  assert.equal(h([12345678]).cards.length, 1)
  assert.equal(h([12345678, 99999999]).error, 'manifest_mismatch')
})
test('no message archive on wrong digest, unverified link, partial write or changed identity', () => {
  const request = { message: 'm', digest: 'd', cards: [{ id: 'one' }] },
    record = { source_id: 'one', resolved: true, collection_id: '0'.repeat(36) }
  const reply = { message: 'm', digest: 'd', status: 'ready', version, records: [record] }
  assert.ok(mayArchive(reply, request))
  for (const change of [
    { message: 'other' },
    { digest: 'wrong' },
    { status: 'review' },
    { records: [] },
    { records: [{ ...record, resolved: false }] },
    { records: [{ ...record, source_id: 'two' }] },
  ])
    assert.ok(!mayArchive({ ...reply, ...change }, request))
})
