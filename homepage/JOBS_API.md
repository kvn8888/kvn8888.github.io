> Canonical agent onboarding: https://www.kevinc.dev/api/job-workflow/discovery — https://www.kevinc.dev/jobs/docs. These notes describe compatibility/history; use the current generated guide for new workflow integrations.

# Job Tracker API for agents

The tracker uses the same `/api/jobs` endpoints for the browser UI and agents.
Agent support becomes available after deploying this change and setting `JOBS_API_KEY`.
Use the canonical API base `https://www.kevinc.dev` directly. The apex domain redirects, and some clients drop authentication headers when following a redirect to another hostname.

## Setup

1. Generate a random key with `openssl rand -hex 32`.
2. Save it as `JOBS_API_KEY` in `/tools/secrets`, or in the deployment environment. Environment-only changes require a redeploy. Runtime overrides take precedence.
3. Store that key in the agent's secret/environment configuration as `JOBS_API_KEY`.

Keys must be at least 32 characters. An unset, empty, or shorter configured key disables agent access. Replace the configured key to rotate it; an empty runtime override disables it. Deleting an override falls back to any environment value.

This is one shared tracker key. It grants read, create, and update access to the shared application tracker. It also supports the collection routes documented in [JOB_COLLECTION_API.md](JOB_COLLECTION_API.md). It grants no delete access, job parsing, statistics, unrelated APIs, or protected pages. Browser users still use their existing Google sessions and page grants. A supplied invalid Authorization header is rejected even if a browser session exists.

## Create an application

```bash
curl --fail-with-body https://www.kevinc.dev/api/jobs \
  -H "Authorization: Bearer $JOBS_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-company-intern-2026-09-04' \
  --data '{
    "company": "Example Company",
    "role": "Software Engineering Intern",
    "date": "2026-09-04",
    "source": "LinkedIn",
    "resume_type": "Full Stack",
    "location": "New York, NY",
    "work_mode": "Hybrid"
  }'
```

First success: HTTP 201, `{"id":123,"message":"Created","replayed":false}`.
Retry: HTTP 200, `{"id":123,"message":"Already created","replayed":true}`.

`Idempotency-Key` is required for agent inserts. Choose one stable key per application and reuse it with the same payload after a timeout or failed response. Keys contain 1–128 ASCII letters, numbers, `.`, `_`, `:`, or `-`. Reusing a key with different input returns HTTP 409. A new key intentionally creates a new entry, even for the same company and role. Multiple agents coordinating the same application should share the same key. Retry protection persists in the database across restarts and key rotation.

If a record is edited later, retrying its original insert still returns the original ID and does not undo the edit. Omitted dates default to the UTC date of the initial insert; retries across midnight still match. Optional empty strings and null are stored as null. Field order and surrounding whitespace do not affect retry matching.

| Field | Rules |
| --- | --- |
| `company`, `role` | Required, nonempty strings, max 2,000 characters each |
| `date` | Optional valid `YYYY-MM-DD`; defaults to today in UTC |
| `description`, `cover_letter` | Optional string or null, max 50,000 characters each |
| `source`, `type`, `resume_type`, `location`, `work_mode` | Optional string or null, max 2,000 characters each |

`cover_letter` can contain the letter text or `"no"`, matching the existing UI. Unknown fields are rejected. Interview status initially defaults to false; use PATCH to change it.

## List and search

```bash
curl --fail-with-body 'https://www.kevinc.dev/api/jobs?q=Example&limit=50&offset=0' \
  -H "Authorization: Bearer $JOBS_API_KEY"
```

Returns `{"jobs":[...],"total":1}`. `q` searches company names; `limit` defaults to 50 and is capped at 200; `offset` defaults to 0. Entries are ordered by application date descending. Internal retry keys and hashes are not returned.

## Update an application

```bash
curl --fail-with-body -X PATCH https://www.kevinc.dev/api/jobs/123 \
  -H "Authorization: Bearer $JOBS_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"interviewed":true}'
```

Accepts any create field plus `interviewed` (boolean, or 0/1 for compatibility with the browser UI). Only supplied fields change. Success returns `{"message":"Updated"}`. An unknown application ID returns HTTP 404.

## Errors and retries

- **400:** Malformed JSON, invalid fields, or missing/invalid insert retry key. Correct the request.
- **401:** Missing or invalid authentication. Check the configured API key.
- **403:** Browser account lacks the relevant page grant.
- **404:** PATCH target does not exist.
- **409:** Insert retry key was already used with different data. Use the original payload to retry, or PATCH the existing entry.
- **500:** Server/database failure. Retry an insert with its original key and payload, using a short backoff.

The optional Google Sheets mirror is best effort and runs only for newly inserted applications. Replays do not resend it. The tracker database is authoritative; a successful insert does not guarantee the Sheets mirror succeeded.

## Local verification

Run `node --test tests/jobs-api.test.cjs` from `homepage/`. Tests execute real route handlers and SQL against a temporary local database, with authentication and secret providers replaced. They do not access the production database or send the Sheets webhook. Proxy callback checks verify key scoping; browser session/grant behavior uses the existing authorization path.

## Optional agent results (September 2026)

All fields below are accepted by POST and PATCH. Omitted values remain null on creation; PATCH only changes supplied fields. Send null to clear a field. Missing measurements must remain null, never estimated or filled with zero. Zero is a real measured duration.

| Field | Type / limit | Meaning |
| --- | --- | --- |
| `other_details` | Text, 1,000,000 characters | Freeform notes, full cover letters, Markdown, or serialized JSON; whitespace is preserved |
| `status` | Text, 2,000 characters | Freeform outcome, e.g. submitted, blocked, failed, skipped, in_progress |
| `application_url` | Text, 2,000 characters | Posting or ATS application URL |
| `external_id` | Text, 2,000 characters | Agent's source record ID; not a unique key or automatic upsert |
| `agent_model` | Text, 2,000 characters | Actual recorded model name, if known |
| `started_at`, `completed_at`, `submitted_at` | ISO 8601 timestamp or null | Include timezone, e.g. `2026-09-07T11:59:00-04:00` |
| `duration_seconds` | Nonnegative finite number or null | Measured duration in seconds; fractions allowed |
| `blocker` | Text, 50,000 characters | What prevented progress |
| `evidence_refs` | Text, 50,000 characters | Paths, URLs, or a JSON-serialized reference list; whitespace is preserved |

`other_details` and `evidence_refs` are omitted from GET /api/jobs lists. Read the complete record with `GET /api/jobs/{id}` (same Bearer key), which returns `{"job":{...}}`. Other new fields appear in both list and detail responses. Existing `cover_letter` remains available with its 50,000-character limit; put larger letters or bundles in `other_details`. The browser Browse tab displays these fields when an application is expanded; editing these fields remains available through PATCH.

Example body for `PATCH /api/jobs/123` to enrich an existing tracker entry:

```json
{
  "external_id": "job-scout:attempt-52",
  "status": "submitted",
  "submitted_at": "2026-09-07T11:59:00-04:00",
  "duration_seconds": null,
  "blocker": null,
  "evidence_refs": "[\"/home/pi/Documents/Job-Scout/receipts/attempt-52.png\"]",
  "other_details": "## Cover letter\nDear hiring team, ...\n\n## Additional notes\nATS receipt confirmed."
}
```

Use PATCH for historical records that already have tracker IDs. For records without IDs, POST still requires company, role, and a stable Idempotency-Key. Reusing an old insertion key with newly added details produces 409; enrich that existing entry with PATCH instead. New fields participate in retry conflict detection, while retries of pre-extension payloads retain their original hash.

These fields describe the latest stored attempt/outcome, not a separate attempt-history table. Preserve multiple attempts as serialized JSON in `other_details` when needed. The existing Sheets mirror still receives only its original field set; the new details are stored in the tracker database.

## Collection opportunities

Use [JOB_COLLECTION_API.md](JOB_COLLECTION_API.md) for the separate collection table, status lifecycle, claim/version protocol, extension and reader credentials, and URL export. Collected opportunities remain in that table after applying; submitted captures continue to use this application API.

## Applied-only site view

The website Browse tab requests `GET /api/jobs?view=applied`; its pagination totals and `/api/jobs/stats` use the same filter. This includes `submitted` and `applied` (case/outer whitespace insensitive), plus legacy application rows with null/blank status from before status tracking existed. Explicit blocked, skipped, captcha, submitted_unverified, pending, and other statuses are excluded even when submitted_at is populated. No rows are changed or deleted.

Agents retain the existing unfiltered `GET /api/jobs` default (`view=all`), and can still read individual records by ID. The collection API is unaffected. Prefer recording non-submitted work in `job_collection` and marking confirmed submissions in `job_applications` with status submitted/applied.

## Optional routing reads (v1)

The discovery response advertises `read_extensions.routing` separately from the versioned client contract. The authenticated list APIs `GET /api/jobs` and `GET /api/job-collection` accept `ats_provider` and `discovery_source` (exact normalized values, case insensitive, ANDed with existing filters). Use `unknown` for missing evidence. Omit either filter for all values. Application example: `/api/jobs?view=applied&ats_provider=greenhouse&discovery_source=jobright`. Opportunity example: `/api/job-collection?status=pending&ats_provider=workday`. Counts and pagination respect both filters.

List and detail records include an optional `routing` object with `ats_provider`, `discovery_source`, `ats_tenant`, `ats_job_id`, `ats_evidence`, and `ats_conflict`. The legacy `source` and any original ATS fields are unmodified. Missing data is null. A conflict flags disagreement between attribution signals. Do not copy derived fields into POST or PATCH payloads. If the v1 views are not installed, unfiltered reads retain the legacy shape and routing filters return 503. See [migration instructions](scripts/job-routing-v1/README.md).
