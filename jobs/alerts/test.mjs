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
import { aligned } from './worker.ts'
test('verify aligned Google results, including Workspace DKIM, reject lookalikes and failed DMARC', () => {
  const from = 'handshake@notifications.joinhandshake.com'
  assert.ok(aligned(from, ['mx.google.com; dkim=pass header.i=@notifications.joinhandshake.com; dmarc=pass']))
  assert.ok(aligned(sender, ['mx.google.com; dmarc=pass header.from=jobright.ai']))
  assert.equal(aligned(sender, ['mx.google.com; dmarc=pass header.from=jobright.ai.invalid']), false)
  assert.equal(aligned(sender, ['mx.google.com; dkim=pass header.i=@jobright.ai; dmarc=fail']), false)
  assert.equal(aligned(sender, ['other; dmarc=pass header.from=jobright.ai']), false)
})
test('forwarded mail still requires a Google-verified aligned signature and SPF, never explicit DMARC failure', () => {
  const from = 'handshake@g.joinhandshake.com',
    s = 'mx.google.com; dkim=pass header.i=@g.joinhandshake.com; spf=pass'
  assert.ok(aligned(from, [s]))
  assert.equal(aligned(from, [s + '; dmarc=fail']), false)
  assert.equal(aligned(from, [s.replace('spf=pass', 'spf=fail')]), false)
  assert.equal(aligned(from, [s.replace('@g.', '@other.')]), false)
  const u = 'https://www.linkedin.com/comm/jobs/view/12345678/?x'
  const li = parseAlert(
    'jobalerts-noreply@linkedin.com',
    'Jobs',
    '<!--[if mso]>' +
      anchor(u, 'Tech') +
      '<![endif]-->' +
      anchor(u, '') +
      anchor(u, 'Tech') +
      '<b>Co &middot; NYC</b>View jobs Manage job alerts Unsubscribe',
  )
  assert.equal(li.cards[0].company, 'Co')
})
test('alternate curated subject still requires a matching digest and intact apply buttons', () => {
  const u = 'https://jobright.ai/jobs/info/' + 'a'.repeat(24),
    s = 'Acme is hiring for “Engineer” like you — 96% match from Jobright - 12/27/2026'
  const h =
    'Your top matches' +
    anchor(u, '<b>Acme</b><b>IT · Startup</b><b>95%</b><b>Engineer</b>') +
    '<b>Chicago, IL</b>' +
    anchor(u, 'APPLY NOW') +
    'View More Opportunities | Unsubscribe'
  assert.equal(parseAlert(sender, s, h).cards.length, 1)
  const latest = 'Latest “Engineer” jobs you might like — 96% match from Jobright - 12/20/2026'
  assert.equal(parseAlert(sender, latest, h).cards.length, 1)
  assert.equal(parseAlert(sender, latest, 'Not an alert').cards.length, 0)
  assert.equal(parseAlert(sender, s, h.replace('APPLY NOW', '')).cards.length, 0)
})
