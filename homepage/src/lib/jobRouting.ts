import type { Client } from '@libsql/client'

// Read projections only. Never use inferred values as write keys or overwrite source.
type Kind = 'applications' | 'collection'
type Key = number | string
export class RoutingError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export const routingCapability = {
  version: 1, filters: ['ats_provider', 'discovery_source'], unknown: 'unknown',
  endpoints: ['/api/jobs', '/api/job-collection'], response: 'job.routing',
  fields: ['ats_provider','discovery_source','ats_tenant','ats_job_id','ats_evidence','ats_conflict'],
} as const

export async function routingQuery(db: Client, kind: Kind, params: URLSearchParams) {
  const parts: string[] = [], args: string[] = []
  // Only constant identifiers reach SQL. Values are always bound, including on both sides of UNION.
  for (const key of routingCapability.filters) {
    const values = params.getAll(key)
    const value = values[0]?.trim().toLowerCase()
    if (values.length > 1 || (value && !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(value))) {
      throw new RoutingError(`Invalid ${key}`, 400)
    }
    if (!value) continue
    if (value === 'unknown') parts.push(`r.${key} IS NULL`)
    else { parts.push(`r.${key} = ?`); args.push(value) }
  }
  // Do not install or modify tables on a read request. Old installations still serve unfiltered reads.
  const check = await db.execute(`SELECT count(*) AS n FROM sqlite_master WHERE type='view' AND name IN
    ('job_application_routes_v1','job_collection_routes_v1','job_application_links_v1','job_submission_routes_v1')`)
  const ready = Number(check.rows[0].n) === 4
  if (!ready && parts.length) throw new RoutingError('Routing views are not installed', 503)
  const match = parts.join(' AND ')
  if (!match) return {ready, condition: '', args}
  if (kind === 'collection') return {ready, condition: `id IN (SELECT r.id FROM job_collection_routes_v1 r WHERE ${match})`, args}
  // Direct rows use expression indexes. Re-evaluate linked submissions using the authoritative
  // collection projection, even when the stored URL is a discovery board. Keep legacy non-submissions.
  const condition = `id IN (
    SELECT r.id FROM job_application_routes_v1 r WHERE ${match}
      AND (r.is_applied = 0 OR r.id NOT IN (SELECT application_id FROM job_application_links_v1))
    UNION ALL
    SELECT r.id FROM job_application_links_v1 l CROSS JOIN job_submission_routes_v1 r
      WHERE r.id=l.application_id AND ${match})`
  return {ready, condition, args:[...args, ...args]}
}

export async function withRouting<T extends {id: Key}>(db: Client, kind: Kind, items: T[], ready?: boolean) {
  if (!items.length || !(ready ?? (await routingQuery(db, kind, new URLSearchParams())).ready)) return items
  // One parameterized query for the page, never a request per result. No evidence or raw answers here.
  const ids = items.map(item=>item.id)
  const bind = ids.map(()=>'?').join(',')
  const cols = 'id,ats_provider,discovery_source,ats_evidence,ats_conflict'
  const sql = kind === 'collection'
    ? `SELECT ${cols},ats_tenant,ats_job_id FROM job_collection_routes_v1 WHERE id IN (${bind})`
    : `SELECT ${cols},ats_tenant,ats_job_id FROM job_submission_routes_v1 WHERE id IN (${bind})
       UNION ALL SELECT ${cols},NULL,NULL FROM job_application_routes_v1 WHERE is_applied=0 AND id IN (${bind})`
  const result = await db.execute({sql,args:kind==='collection'?ids:[...ids,...ids]})
  const routes = new Map(result.rows.map(({id,ats_conflict,...data})=>[String(id),{...data,ats_conflict:!!ats_conflict}]))
  return items.map(item=>({...item,routing:routes.get(String(item.id)) ?? null}))
}
