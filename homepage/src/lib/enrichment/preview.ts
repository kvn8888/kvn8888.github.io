import type { Client } from '@libsql/client'
import { z } from 'zod'
import { appliedJobsPredicate } from '@/lib/appliedJobs'
import { planInvestigations, type Lead, type Snapshot } from '@/lib/enrichment/planner'

// One SQLite statement gives membership, both link directions and guards the same snapshot.
// Never load description bodies, application answers, evidence blobs or source URLs.
export const previewSql = `
WITH queue AS MATERIALIZED (SELECT id FROM job_review_queue_v1),
shared AS (
 SELECT k FROM job_alert_keys GROUP BY k HAVING count(DISTINCT collection_id)>1
), ambiguous AS (
 SELECT DISTINCT collection_id FROM job_alert_keys JOIN shared USING(k)
), applied AS NOT MATERIALIZED (
 SELECT id,application_url,company,role,collection_id FROM job_applications
 WHERE application_url IS NOT NULL AND ${appliedJobsPredicate}
), exact AS (
 SELECT DISTINCT j.id FROM job_collection j JOIN applied a
 ON a.application_url IN (coalesce(j.application_url,j.source_url),j.source_url)
 AND a.company=coalesce(j.company,'') COLLATE NOCASE AND a.role=coalesce(j.role,'') COLLATE NOCASE
 WHERE a.collection_id IS NOT j.id
 AND NOT EXISTS (SELECT 1 FROM json_each(j.application_ids_json) WHERE value=a.id AND type='integer')
)
SELECT json_object('kind','member','id',id) AS item FROM queue
UNION ALL
SELECT json_object('kind','owner','id',j.id,'ids',json(j.application_ids_json),
 'active',EXISTS(SELECT 1 FROM job_attempts t WHERE t.collection_id=j.id AND t.state='running'),
 'conflict',j.id IN (SELECT collection_id FROM ambiguous) OR j.id IN (SELECT id FROM exact)
 OR EXISTS(SELECT 1 FROM job_blockers b WHERE b.collection_id=j.id AND b.status='open')
 OR EXISTS(SELECT 1 FROM job_attempts t WHERE t.collection_id=j.id AND t.outcome='submission_unknown'
   AND NOT EXISTS(SELECT 1 FROM job_blockers b WHERE b.attempt_id=t.id
     AND b.reason_code='submission_unknown' AND b.status='resolved')))
FROM job_collection j
UNION ALL
SELECT json_object('kind','application','id',id,'collectionId',collection_id,'status',status,
 'confirmed',CASE WHEN confirmed_at IS NOT NULL OR lower(trim(status)) IN ('submitted','applied') THEN 1 ELSE 0 END)
FROM job_applications WHERE collection_id IS NOT NULL OR id IN
 (SELECT s.value FROM job_collection j,json_each(j.application_ids_json) s WHERE j.application_ids_json<>'[]')
UNION ALL
SELECT json_object('kind','lead','id',j.id,'company',j.company,'role',j.role,'seen',j.first_seen_at,
 'availability',j.availability,'description',j.description_status,'postedAt',j.posted_at,
 'located',coalesce(length(trim(j.location)),0)>0 OR json_array_length(j.locations_json)>0,
 'conflict',r.ats_conflict,'provider',r.url_ats,'tenant',j.ats_tenant,
 'https',coalesce(j.application_url GLOB 'https://*',0),'resolution',j.resolution_status)
FROM queue q JOIN job_collection j ON j.id=q.id JOIN job_collection_routes_v1 r ON r.id=q.id
`

const id = z.string().min(1)
const appId = z.number().int().positive()
const flag = z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1)
const optionalText = z.string().nullable()
const record = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('member'), id }),
  z.object({ kind: z.literal('owner'), id, ids: z.array(appId), active: flag, conflict: flag }),
  z.object({
    kind: z.literal('application'),
    id: appId,
    collectionId: optionalText,
    status: optionalText,
    confirmed: flag,
  }),
  z.object({
    kind: z.literal('lead'),
    id,
    company: optionalText,
    role: optionalText,
    seen: z.string(),
    availability: z.enum(['open', 'unknown']),
    description: z.enum(['missing', 'partial', 'full']),
    postedAt: optionalText,
    located: flag,
    conflict: flag,
    provider: optionalText,
    tenant: optionalText,
    https: flag,
    resolution: z.string(),
  }),
])

function checkCoverage(ids: string[], expected: Set<string>) {
  if (
    ids.length !== expected.size ||
    new Set(ids).size !== ids.length ||
    ids.some((key) => !expected.has(key))
  )
    throw Error('Inconsistent queue')
}

export async function investigationPreview(db: Pick<Client, 'execute'>, nowMs: number) {
  const result = await db.execute(previewSql)
  const records = result.rows.map((row) => record.parse(JSON.parse(String(row.item))))
  const members = records.filter((r) => r.kind === 'member').map((r) => r.id)
  const expected = new Set(members)
  checkCoverage(members, expected)
  const owners = records
    .filter((r) => r.kind === 'owner')
    .map((r) => ({
      id: r.id,
      applicationIds: r.ids,
      activeAttempt: r.active,
      conflict: r.conflict,
      requisition: null,
    }))
  const byId = new Map(owners.map((r) => [r.id, r]))
  if (owners.length !== byId.size) throw Error('Duplicate owner')
  const details = records.filter((r) => r.kind === 'lead')
  checkCoverage(
    details.map((r) => r.id),
    expected,
  )
  const labels = new Map(details.map((r) => [r.id, r]))
  const queue = details.map((r): Lead => {
    const owner = byId.get(r.id)
    if (!owner) throw Error('Missing owner')
    const direct = r.https && r.provider !== null && r.resolution === 'resolved'
    return {
      ...owner,
      conflict: owner.conflict || r.conflict,
      availability: r.availability,
      description: r.description,
      locationKnown: r.located,
      postedAt: r.postedAt,
      // No authoritative current-posting or requisition assertions exist in this schema.
      verifiedCurrent: false,
      closureNotice: false,
      supportedDirect: direct,
      boardKey:
        r.https && r.provider && r.tenant && r.resolution === 'in_board'
          ? JSON.stringify([r.provider, r.tenant])
          : null,
      // "Promising" means we have search terms and a description gap.
      // This rule says nothing about the candidate's fit for the role.
      promising: Boolean(r.company?.trim() && r.role?.trim() && r.located && r.description !== 'full'),
    }
  })
  const snapshot: Snapshot = {
    queue,
    nowMs,
    rubricVersion: 'preview-1',
    profileVersion: 'none',
    related: owners.filter((r) => !expected.has(r.id)),
    applications: records
      .filter((r) => r.kind === 'application')
      .map((r) => ({
        id: r.id,
        collectionId: r.collectionId,
        status: r.status,
        confirmedSubmission: r.confirmed,
      })),
  }
  const { decisions, day } = planInvestigations(snapshot)
  checkCoverage(
    decisions.map((d) => d.id),
    expected,
  )
  const top = decisions.filter((d) => d.band !== null).slice(0, 50)
  // When selected < available, ID order decided which tied leads made the cut.
  const lastBand = top.at(-1)?.band
  const cutoff =
    lastBand == null
      ? null
      : {
          band: lastBand,
          selected: top.filter((d) => d.band === lastBand).length,
          available: decisions.filter((d) => d.band === lastBand).length,
        }
  const selected = new Set(top.map((d) => d.id))
  const gated = new Set(decisions.filter((d) => d.outcome === 'gated').map((d) => d.id))
  const eligible = queue.filter((r) => !gated.has(r.id))
  // Baseline scores only order the comparison lists. They never feed back into
  // decide(). Overlap measures agreement, not whether a lookup proved useful.
  function compare(score: (lead: Lead) => number) {
    const baseline = [...eligible]
      .sort((a, b) => score(b) - score(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, 50)
    return { size: baseline.length, overlap: baseline.filter((r) => selected.has(r.id)).length }
  }
  const graduate = (r: Lead) =>
    Number(/\b(graduate|new grad|entry.level|junior)\b/i.test(labels.get(r.id)!.role ?? ''))
  const recent = (r: Lead) => Date.parse(labels.get(r.id)!.seen) || 0
  const signals = {
    direct: eligible.filter((r) => r.supportedDirect).length,
    promising: eligible.filter((r) => r.promising).length,
    graduate: eligible.filter(graduate).length,
    distinctDiscoveryTimes: new Set(eligible.map(recent)).size,
    publicationKnown: eligible.filter((r) => r.postedAt).length,
  }
  const actions: Record<string, number> = {}
  for (const d of decisions) actions[d.action] = (actions[d.action] ?? 0) + 1
  return {
    day,
    rubricVersion: snapshot.rubricVersion,
    total: expected.size,
    gated: gated.size,
    deferred: decisions.filter((d) => d.outcome === 'deferred').length,
    actions,
    signals,
    bands: [1, 2, 3, 4].map((band) => ({
      band,
      count: decisions.filter((d) => d.band === band).length,
    })),
    cutoff,
    tied: decisions.filter((d) => d.tied).length,
    top50: top.map(({ id, action, band, reason, gaps, confidence, tied }) => {
      const { company, role } = labels.get(id)!
      return { id, company, role, action, band, reason, gaps, confidence, tied }
    }),
    baselines: {
      directFirst: compare((r) => Number(r.supportedDirect)),
      discoveryRecency: compare(recent),
      graduateKeyword: compare(graduate),
    },
  }
}
