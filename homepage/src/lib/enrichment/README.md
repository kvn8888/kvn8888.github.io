# Investigation planner (5B.1 and 5B.2)

The planner proposes the next evidence check for each pending opportunity.
It has no authority to apply, merge, expire, disqualify, change user priority,
claim work or perform the suggested check. No database or provider adapter is
part of this phase.

## Snapshot contract

A future reader must build a consistent snapshot. Fail the read on incomplete
history queries. Empty arrays mean checked and absent. Preaggregate one-to-many
evidence before joining. Reject duplicate IDs instead of silently losing rows.

| Input | Meaning and source |
| --- | --- |
| queue | Exactly one Lead per job_review_queue_v1 ID. Use the view only for membership. Join job_collection and job_collection_routes_v1 by ID. |
| related | Off-queue Opportunity records for verified aliases and all reverse owners, including archived records. Include their claims and conflicts. |
| id, applicationIds | Collection ID and all integer references in application_ids_json. Preserve dangling references. |
| applications | Union of job_applications referenced in either direction, including collection_id matches and every status. Include all owners even when forward and reverse references disagree. Neither job_submission_routes_v1 nor job_application_links_v1 is exhaustive. |
| confirmedSubmission | Positive evidence of submission for that linked opportunity, independent of current status. Never infer it from a draft, a partial receipt or a blank status. Unknown history goes to review. |
| requisition | Optional verified employer-scoped requisition key. Preserve provenance and distinguish source aliases, provider/tenant/posting tuples, requisition references, internal IDs and location variants upstream. Never infer equivalence from similar titles, URLs or cities. |
| conflict, activeAttempt | Flag incompatible or ambiguous evidence and unresolved ownership. Check job_attempts, current claims and open job_blockers for every owner and alias. Unresolved submission_unknown outcomes and open blockers set conflict even after an attempt finishes. Treat uncertain claim state as a conflict. |
| availability, closureNotice | Collection availability and explicit closure evidence. A closure notice overrides open structured metadata. Unknown availability allows investigation. |
| description, verifiedCurrent | Description completeness and independent verification that the evidence belongs to the current posting and is still current. A full inventory snapshot alone is insufficient. |
| postedAt, locationKnown | Employer publication date or null and presence of location evidence. Discovery and repeat alerts never establish freshness. Old dates alone do not establish closure. |
| supportedDirect, boardKey | Supported resolved posting route and optional verified employer board identifier, derived from resolution, provider, tenant and destination evidence. Neither authorizes a request. |
| promising | Versioned rubric indicates that resolving a gap could change the decision. False includes unknown and never means ineligible. |
| nowMs, profileVersion, rubricVersion | Injected UTC clock and opaque policy versions. Use synthetic values in tests. |

Mirror the claimAttempt duplicate guard as well. Set conflict for an otherwise
unlinked application matching the applied predicate, application or source URL
and case-insensitive company and role. This requires review, never an inferred
identity. Reject a non-null collectionId missing from the supplied owner set.
Multiple owners always require review, even within one verified alias group.
A shared requisition does not prove which record owns the application.

Keep identity assertions separate from collection records. Sharing a canonical URL
or ATS tuple through updates can violate uniqueness and invalidate versioned claims.

## Precedence and acceptance

1. Review identity conflicts, missing linked rows and multiple owners first.
2. Suppress duplicate recommendations on confirmed history. Preserve the active
   flag even here. Otherwise resume active work, then review any remaining history.
3. Review closure evidence. Never change availability.
4. Rank by effort and decision value in four bands. Reuse verified open complete
   evidence, check supported direct sources, investigate promising leads, then
   check other known boards. Defer remaining leads until new evidence appears.
   Only board checks share a task. Every target retains its own decision.
5. Report ties within each band and order by ID for replay. Unranked decisions
   follow in ID order. Confidence describes evidence, never a probability.
   The per-ID SHA-256 fingerprint covers normalized decision inputs, linked
   history, versions and UTC day. Bump rubricVersion whenever planner rules change. Recompute ties and groups over the full queue.

Run `node --test homepage/tests/job-enrichment.test.cjs` on Node 22.18+ offline.
Synthetic cases must account for every ID once, catch both link directions across
all statuses, protect attempts, preserve distinct targets and reproduce identical
results on reordered input. No credentials, employer requests, writes, ingestion
hooks or production ranking. A hosted shadow evaluation requires separate review.
