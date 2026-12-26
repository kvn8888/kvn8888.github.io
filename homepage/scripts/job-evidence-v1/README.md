# Job Tracker evidence v1

This archive is independent of the public résumé endpoint, the workspace bucket,
the jobs API tokens, and the extension contract. Only signed-in `ALLOWED_EMAILS`
owners may use `/api/jobs/evidence`. POST requires a matching Origin. Downloads
are attachments served by the authenticated route, never public object links.

## Activate

1. Use a private Standard `job-tracker-evidence` bucket, no public hostname or
   expiration rule. Grant an account token Object Read & Write for this bucket
   only. Set **production-only secret** `JOBS_EVIDENCE_R2` in the homepage
   project to JSON with `account` (account ID), `accessKeyId`, `secretAccessKey`.
   Do not use the runtime override sync, previews or a `NEXT_PUBLIC_` variable.
2. Deploy after the collection and workflow migrations. Open Evidence as owner.
   First inventory applies the additive schema in `src/lib/jobEvidenceSchema.ts`.
   `?access=1` is a capability check, not a storage health check. Verify a PDF
   round trip before initializing the posting archive.
3. POST JSON `{"action":"seed"}` once as owner to enqueue full descriptions with
   no snapshots, including archived records. These are **tracker_inventory**,
   not proof of the text at submission or current employer availability. POST
   `{"action":"drain"}` until pending is zero (12 per pass, one per opportunity).
   Verify the resulting counts, object retrieval, hashes and foreign keys.

After activation, collection triggers capture full postings on insert or a
substantive edit. Collection writes schedule a bounded drain after the response.
If interrupted, use Retry queued snapshots or the next collection write. JSON
keeps exact captured text and selected source fields; normalized text, role,
company, location, work mode, employment type and posting date drive revisions.
A change back to an older text is a new revision. Status, expiry, URL-only and
last-seen refreshes are not revisions. No form fields or answers are included.

PDF structural checks and a 4 MiB cap are upload guards, not malware scanning.
Names and categories are not evidence of exact bytes. Planned versions never
become submitted versions automatically. A verified pin requires an explicit
owner confirmation or receipt note; do not include private disclosures in notes.
A conflicting pin is rejected, not overwritten. No mutation of legacy counts.

## Failure handling

Keys are SHA-256 addressed, PUT is create-only, and each object is verified on
write and read. An interrupted SQL commit can leave an unreferenced object;
retry with the same input. Never purge based on filenames. This is application
immutability, not a regulatory retention lock against a bucket administrator.

To suspend, disable the production secret and redeploy or revert the code.
The triggers continue to preserve pending edits. To fully stop capture, run
`pause.sql` while writers are paused. Preserve all evidence, links, pending
rows and objects. Redeploy with the secret and reopen Evidence to reinstall
triggers before resuming writes. Rotate by replacing the secret, deploying,
verifying downloads, then revoking the old scoped token.

Local test: `node --test tests/job-evidence.test.cjs` (in-memory DB, mock R2).
