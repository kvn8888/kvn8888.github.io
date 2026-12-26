# Job tracker · Phase 1 · routing schema v1

Additive read projections for the job tracker. Install these once after the base jobs, collection, and workflow schema. The API recognizes them automatically. There is no migration in a GET request.

## Live use

- `job_submission_routes_v1` is the one-row-per-counted-submission reporting view. It applies the tracker’s legacy predicate (empty status or applied/submitted), not every row. It prefers the native collection ID, otherwise one unambiguous application_ids_json link. No company/title joins. Direct captured ATS, verified host patterns and exact legacy ATS labels are distinguished by ats_evidence. Inspect ats_conflict before analytics. Unrecognized values stay NULL. This is not a rewrite of the originals or a claim that unknown providers can be recovered.
- `job_application_routes_v1` is the directly indexed standalone application projection, including unconfirmed rows. Filter `is_applied=1` for counted records. `job_collection_routes_v1` includes archived records, priority, host and original ATS identifiers. Existing ATS tenant and requisition IDs are preserved, not inferred from arbitrary IDs. An employer-hosted page or discovery board URL alone is not proof of an ATS. A raw source that only names the ATS is not counted as evidence of discovery channel. Some discovery information is only in `discovery_detail`.
- `job_application_links_v1` maps IDs. `job_source_aliases_v1` restricts JSON traversal to records with aliases. `job_review_queue_v1` includes pending, unarchived, non-expired leads; a listing with unknown availability still needs an opening check. No new priority scoring or application logic is installed.

```sql
SELECT coalesce(ats_provider,'unknown') AS provider,count(*) AS applications
FROM job_submission_routes_v1 GROUP BY 1 ORDER BY 2 DESC;
SELECT id,raw_source,discovery_source,ats_provider,ats_evidence,ats_conflict
FROM job_submission_routes_v1 ORDER BY id DESC LIMIT 20;
SELECT id,company,role FROM job_application_routes_v1
WHERE ats_provider='workday' AND is_applied=1 ORDER BY date DESC,id DESC LIMIT 20;
SELECT id,company,role,priority_rank FROM job_review_queue_v1
WHERE priority_lane='review' ORDER BY priority_rank,id;
```

## Source and operations

- The alias query optimization in homepage/src/lib/jobCollection.ts permits indexed primary and source URL lookups and limits JSON traversal to nonempty arrays. Routing fields are a read-only extension to the existing tracker endpoints, not writable identities. The existing versioned contract and signed extension release are unchanged.
- The generator `node build.cjs` deterministically reproduces `up.sql` and `down.sql`. For another database, verify schema compatibility and take a consistent SQLite export first. Run `node test.cjs /absolute/path/to/export.sqlite` with the homepage libSQL dependency installed. This uses only a disposable local copy. Apply `up.sql` via a trusted maintenance connection, preferably in a transaction. Do not rerun it to change a definition: IF NOT EXISTS is a no-op on existing objects. Use a versioned migration for changes. Roll back using `down.sql` on a fresh maintenance connection only if the deployed objects match this version. It drops only the new views/indexes, not application tables. Use an idle window. Keep the protected backup private.
- Tests: indexed lookup plans, data/ID preservation, repeated migration, rollback, aliases, malformed destination and unknown providers, conflicts and queue expiry. Backend regression tests: `node --test tests/job-collection.test.cjs tests/job-workflow.test.cjs tests/job-handoff.test.cjs tests/jobs-api.test.cjs` from homepage. No alerts, archiving, uploads, R2, Google services, billing changes or submissions are performed by the migration.
