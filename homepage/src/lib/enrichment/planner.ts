import { createHash } from 'node:crypto'

export interface Opportunity {
  id: string
  // Only independently verified, employer-scoped keys may connect aliases.
  requisition: string | null
  applicationIds: readonly number[]
  conflict: boolean
  activeAttempt: boolean
}

export interface Lead extends Opportunity {
  availability: 'open' | 'unknown' | 'expired'
  closureNotice: boolean
  description: 'missing' | 'partial' | 'full'
  verifiedCurrent: boolean
  postedAt: string | null
  locationKnown: boolean
  supportedDirect: boolean
  boardKey: string | null
  promising: boolean
}

export interface Application {
  id: number
  collectionId: string | null
  status: string | null
  confirmedSubmission: boolean
}

export interface Snapshot {
  nowMs: number
  rubricVersion: string
  profileVersion: string
  queue: readonly Lead[]
  // Includes off-queue owners of reverse links and verified aliases.
  related: readonly Opportunity[]
  applications: readonly Application[]
}

function indexById<T extends { id: string | number }>(rows: readonly T[]) {
  const index = new Map<T['id'], T>()
  for (const row of rows) {
    if (!row.id || index.has(row.id)) throw Error('Missing or duplicate ID')
    index.set(row.id, row)
  }
  return index
}

function add<K, V>(groups: Map<K, Set<V>>, key: K, value: V) {
  if (!groups.has(key)) groups.set(key, new Set())
  groups.get(key)!.add(value)
}

function histories(snapshot: Snapshot) {
  const records = indexById([...snapshot.queue, ...snapshot.related])
  const applications = indexById(snapshot.applications)
  const owners = new Map<number, Set<string>>()
  const links = new Map<string, Set<number>>()
  const aliases = new Map<string, Set<string>>()
  function link(id: string, applicationId: number) {
    add(owners, applicationId, id)
    add(links, id, applicationId)
  }
  for (const row of records.values()) {
    if (row.requisition) add(aliases, row.requisition, row.id)
    for (const id of row.applicationIds) link(row.id, id)
  }
  for (const app of applications.values()) {
    if (app.collectionId === null) continue
    if (!records.has(app.collectionId)) throw Error('Missing application owner in snapshot')
    link(app.collectionId, app.id)
  }

  return (lead: Lead) => {
    const ids = lead.requisition ? aliases.get(lead.requisition)! : new Set([lead.id])
    const rows = [...ids].sort().map(id => records.get(id)!)
    const appIds = new Set(rows.flatMap(row => [...(links.get(row.id) ?? [])]))
    const history = [...appIds].sort((a, b) => a - b).map(id => {
      const app = applications.get(id)
      return {
        id, owners: [...owners.get(id)!].sort(), missing: !app,
        status: app?.status ?? null, submitted: app?.confirmedSubmission ?? false,
      }
    })
    return {
      aliases: rows.map(row => row.id),
      conflict: rows.some(row => row.conflict) ||
        history.some(app => app.missing || app.owners.length !== 1),
      active: rows.some(row => row.activeAttempt),
      history,
    }
  }
}

type History = ReturnType<ReturnType<typeof histories>>
type Action = 'review-identity' | 'suppress-duplicate' | 'resume' | 'review-history'
  | 'review-closure' | 'reuse' | 'check-direct' | 'check-board' | 'find-source'

function hasVerifiedPosting(row: Lead) {
  return row.verifiedCurrent && row.description === 'full' && row.availability === 'open'
}

/**
 * Pick the next evidence check for one lead. The first matching rule wins.
 * Each branch returns a new decision, leaving the lead and its application
 * priority unchanged. A null band keeps gated and deferred leads out of the ranking.
 */
function decide(row: Lead, context: History) {
  // Resolve identity and prior activity before considering any new investigation.
  const gate = (action: Action, reason: string) =>
    ({ outcome: 'gated', action, reason, band: null } as const)
  if (context.conflict) return gate('review-identity', 'Conflicting identity or unresolved link')
  if (context.history.some(app => app.submitted))
    return gate('suppress-duplicate', 'Confirmed submission for this requisition')
  if (context.active) return gate('resume', 'An attempt already owns this work')
  if (context.history.length) return gate('review-history', 'Prior activity requires review')
  if (row.closureNotice || row.availability === 'expired')
    return gate('review-closure', 'Check closure before further investigation')

  // Bands are ordered groups: 1 comes before 2, with no implied size of the gap.
  // The caller supplies all three fields. For example, rank(2, 'check-direct', ...)
  // returns a decision with band = 2 and action = 'check-direct'.
  const rank = (band: number, action: Action, reason: string) =>
    ({ outcome: 'ranked', band, action, reason } as const)
  if (hasVerifiedPosting(row))
    return rank(1, 'reuse', 'Current verified posting already available')
  if (row.supportedDirect) return rank(2, 'check-direct', 'Supported direct posting')
  // A board tells us where to look. The promising flag determines whether
  // to prioritize that lookup alongside other leads with useful evidence gaps.
  const action = row.boardKey ? 'check-board' : 'find-source'
  if (row.promising) return rank(3, action, 'Useful evidence could change the decision')
  if (row.boardKey) return rank(4, action, 'Known board reduces lookup effort')
  return { outcome: 'deferred', band: null, action,
    reason: 'No supported route or strong investigation signal yet' } as const
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Return one decision per queue ID. Multiple leads can share a board lookup. */
export function planInvestigations(snapshot: Snapshot) {
  const day = new Date(snapshot.nowMs).toISOString().slice(0, 10)
  const contextFor = histories(snapshot)
  const boards = new Map<string, Set<string>>()
  const counts = new Map<number, number>()
  const decisions = snapshot.queue.map(row => {
    const context = contextFor(row)
    const decision = decide(row, context)
    if (decision.band !== null) counts.set(decision.band, (counts.get(decision.band) ?? 0) + 1)
    if (decision.action === 'check-board' && row.boardKey) add(boards, row.boardKey, row.id)
    const gaps = []
    if (!row.verifiedCurrent) gaps.push('verification')
    if (row.description !== 'full') gaps.push('description')
    if (row.availability === 'unknown') gaps.push('availability')
    if (!row.locationKnown) gaps.push('location')
    if (!row.postedAt) gaps.push('publication-date')
    if (!row.requisition || context.conflict) gaps.push('identity')
    const inputHash = createHash('sha256').update(JSON.stringify([
      day, snapshot.rubricVersion, snapshot.profileVersion, row.id, row.requisition,
      row.availability, row.closureNotice, row.description, row.verifiedCurrent,
      row.postedAt, row.locationKnown, row.supportedDirect, row.boardKey, row.promising, context,
    ])).digest('hex')
    // Spread the outcome, band, action and reason from decide() into the result.
    // Confidence describes posting evidence and does not affect the order.
    return {
      id: row.id, ...decision, inputHash, gaps,
      confidence: context.conflict || row.closureNotice ? 'conflicting'
        : hasVerifiedPosting(row) ? 'verified' : 'incomplete',
      linkedApplicationIds: context.history.map(app => app.id),
      activeAttempt: context.active,
    }
  })
  // Unranked decisions sort last. ID makes ties reproducible without implying
  // that one lead in the same band is more valuable than another.
  decisions.sort((a, b) => (a.band ?? Infinity) - (b.band ?? Infinity) || compare(a.id, b.id))
  return {
    day,
    decisions: decisions.map(d => ({ ...d, tied: d.band !== null && counts.get(d.band)! > 1 })),
    boardTasks: [...boards.keys()].sort().map(boardKey => ({
      boardKey, targets: [...boards.get(boardKey)!].sort(),
    })),
  }
}
