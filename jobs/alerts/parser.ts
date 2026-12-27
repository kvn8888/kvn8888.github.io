import { unzlibSync } from 'fflate'
export const version = 'alerts-1.0.0'
export const senders = {
  jobright: ['noreply@jobright.ai'],
  linkedin: ['jobalerts-noreply@linkedin.com'],
  handshake: ['handshake@g.joinhandshake.com', 'handshake@notifications.joinhandshake.com'],
}
export type Provider = keyof typeof senders
export type Card = { id: string; company: string; role: string; location: string }
export type Parsed = { provider: Provider; cards: Card[]; error?: string }
function text(html: string) {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[\u034f\u200b-\u200f\ufeff]/g, '')
    .split(/<[^>]*>/g)
    .map((s) =>
      s
        .replace(/&#(\d{1,6});/g, (_, n) => String.fromCodePoint(+n))
        .replace(/&#x([a-f0-9]{1,5});/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .replace(
          /&(amp|quot|apos|nbsp|lt|gt|ndash|mdash|rsquo|middot|bull);/gi,
          (_, k) =>
            ({
              middot: '·',
              bull: '•',
              amp: '&',
              quot: '"',
              apos: "'",
              nbsp: ' ',
              lt: '<',
              gt: '>',
              ndash: '–',
              mdash: '—',
              rsquo: '’',
            })[k.toLowerCase()] || _,
        )
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
}
function check(value: unknown, reason = 'template_changed'): asserts value {
  if (!value) throw new Error(reason)
}
function inflate(raw: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  let acc = 0,
    bits = 0
  const data = []
  check(raw.length < 4096 && /^[\w-]+={0,2}$/.test(raw), 'bad_destination')
  for (const c of raw.replace(/=+$/, '')) {
    acc = (acc << 6) | alphabet.indexOf(c)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      data.push((acc >> bits) & 255)
    }
  }
  const bytes = unzlibSync(new Uint8Array(data), { out: new Uint8Array(8193) })
  check(bytes.length < 8193, 'large_destination')
  const params = String.fromCharCode(...bytes).split('&')
  const param = (k: string) => {
    const entries = params.filter((x) => x.startsWith(k + '='))
    check(entries.length === 1, 'bad_destination')
    return decodeURIComponent(entries[0].slice(k.length + 1).replace(/\+/g, ' '))
  }
  const dest = param('l').match(/^https:\/\/rit\.joinhandshake\.com\/job-search\/(\d{5,12})(?:[/?#]|$)/i)
  check(dest, 'bad_destination')
  const ids = JSON.parse(param('job_ids'))
  check(Array.isArray(ids) && ids.every((n) => Number.isSafeInteger(n)), 'invalid_manifest')
  return { id: dest[1], ids: ids.map(String) }
}
export function parseAlert(from: string, subject: string, html: string): Parsed | null {
  const provider = (Object.keys(senders) as Provider[]).find((p) => senders[p].includes(from.toLowerCase()))
  if (
    !provider ||
    /^(?:re|fw|fwd):|messaged you|interview|verification code|application (?:received|update|confirmation)|invitation|password reset/i.test(
      subject,
    )
  )
    return null
  if (
    provider === 'handshake' &&
    !/top applicant for|^flexible jobs near you|^"Search on |^new matches for/i.test(subject)
  )
    return null
  const digest =
    /your (?:top )?job matches for|(?:is hiring for .+ like you|^latest .+ jobs you might like) .{0,4}\d{1,3}% match from Jobright/i.test(
      subject,
    )
  if (provider === 'jobright' && !digest && !/just posted a \d+% match/i.test(subject)) return null
  const cards: Card[] = []
  try {
    check(html.length > 50 && html.length <= 500000, 'body_size')
    html = html.replace(/<!--[\s\S]*?-->/g, '')
    const t = text(html),
      all = t.join(' ')
    check(/unsubscribe/i.test(all), 'missing_footer')
    const links = Array.from(
      html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi),
      (m) => ({ url: m[2], lines: text(m[3]) }),
    )
    if (provider === 'jobright') {
      check(digest ? /top matches/i.test(all) : /Jobright Instant Alert/i.test(all))
      check(/View More Opportunities/.test(all))
      const a = links.filter((l) => /\/jobs\/info\//i.test(l.url)),
        stride = digest ? 2 : 3
      const scores = t.map((s, i) => (/^\d{1,3}%$/.test(s) ? i : -1)).filter((i) => i >= 0)
      check(
        scores.length * stride === a.length &&
          scores.length === t.filter((s) => s === 'APPLY NOW').length &&
          links.filter((l) => l.lines.join(' ') === 'APPLY NOW').length === scores.length,
        'card_count',
      )
      for (const [n, i] of scores.entries()) {
        const group = a.slice(n * stride, (n + 1) * stride),
          ids = group.map(
            (l) => l.url.match(/^https:\/\/jobright\.ai\/jobs\/info\/([a-f\d]{24})\/?(?:[?#]|$)/i)?.[1],
          )
        const id = ids[0]
        check(
          id && ids.every((x) => x === id) && group[stride - 1].lines.join(' ') === 'APPLY NOW',
          'link_mismatch',
        )
        const company = t[i - 2],
          role = t[i + 1],
          location = t[i + 2]?.startsWith('$') ? t[i + 3] : t[i + 2]
        check(
          t[i - 1]?.includes('·') &&
            group[stride - 2].lines.includes(role) &&
            (digest ? group[0].lines.includes(company) : group[0].lines.length === 0) &&
            !/(referrals|\bago\b|APPLY NOW)/i.test(location),
          'card_shape',
        )
        cards.push({ id, company, role, location })
      }
    } else if (provider === 'linkedin') {
      check(/Manage job alerts/i.test(all) && /View jobs/i.test(all))
      const a = links.filter((l) => /\/jobs\/view\//i.test(l.url)),
        companies = t.map((s, i) => (s.includes(' · ') ? i : -1)).filter((i) => i >= 0)
      check(a.length === companies.length * 2, 'card_count')
      for (const [n, i] of companies.entries()) {
        const pair = a.slice(2 * n, 2 * n + 2),
          ids = pair.map(
            (l) =>
              l.url.match(
                /^https:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(\d{7,13})\/?(?:[?#]|$)/i,
              )?.[1],
          )
        const id = ids[0]
        check(id && id === ids[1] && pair[1].lines.join(' ') === t[i - 1], 'link_mismatch')
        const [company, ...where] = t[i].split(' · ')
        cards.push({ id, company, role: t[i - 1], location: where.join(' · ') })
      }
    } else {
      check(
        /Your weekly jobs round-up|New matches for your saved search|Flexible work that fits your schedule/i.test(
          all,
        ) && /view more jobs/i.test(all),
      )
      const group = links.filter((l) => l.lines.some((s) => s.includes('•'))),
        manifest: string[][] = []
      check(group.length === t.filter((s) => s.includes('•')).length, 'card_count')
      for (const link of group) {
        const match = link.url.match(
          /^https:\/\/email\.(?:g|notifications)\.joinhandshake\.com\/c\/([\w=-]+)$/i,
        )
        check(match, 'bad_destination')
        const { id, ids } = inflate(match[1])
        manifest.push(ids)
        const [company, role, detail] = link.lines
        check(link.lines.length === 3 && detail.includes('•'), 'card_shape')
        cards.push({ id, company, role, location: detail.split('•').pop()!.trim() })
      }
      check(
        manifest.every((ids) => ids.length === cards.length && ids.every((id, i) => id === cards[i].id)),
        'manifest_mismatch',
      )
    }
    check(
      cards.length &&
        cards.length <= 25 &&
        cards.every((c) =>
          [c.company, c.role, c.location].every(
            (v) => v && v.length <= 400 && !/https?:\/\/|[\x00-\x1f]/i.test(v),
          ),
        ),
      'invalid_card',
    )
    const unique = new Map<string, Card>()
    for (const c of cards) {
      const prev = unique.get(c.id)
      check(!prev || (prev.company === c.company && prev.role === c.role), 'conflicting_duplicate')
      unique.set(c.id, c)
    }
    return { provider, cards }
  } catch (e) {
    const reason = (e as Error).message
    return { provider, cards: [], error: /^[a-z_]{3,32}$/.test(reason) ? reason : 'invalid_template' }
  }
}
