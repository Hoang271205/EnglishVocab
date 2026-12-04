# Frontend and API load improvements

## Current release — tasks 12–16 completed

READY production deployment `dpl_J8GqjPx9ydn7ZdsKDLZXHGB97R7V`, application commit
`088b2097bf2498921d5be178ddcc44d69fe924c3`, serves EnglishVocab in sin1.
All 68 existing progress rows were migrated; no unmigrated rows remain. Digests
of authoritative progress fields match before/after migration. Production startup
uses one bootstrap (no settings/learn-active/review-active initializer requests).
Queue filtering, server-confirmed grading, metadata retention, owner-only account
export and protocol-1 snapshots passed with a cleaned synthetic account.

The final fixed-profile production run measured 100/100 answers under 1000 ms:
p50 175.1 ms, p95 258.6 ms, max 358.8 ms. This is a single-user synthetic run,
not a guarantee for all traffic; platform cold starts were not forced. The
same dataset fingerprint and 390×844/4× CPU/80 ms/5Mbps-down/1Mbps-up profile
were retained, including the first answer and ten idle-6s cases. Every receipt
was verified outside its transaction; the benchmark fixture was cleaned.
Evidence: `docs/performance/scaling-production-2026-12-04.json` and
`docs/performance/review-latency-production-phase1216-2026-12-04.json`.
Task 09 remains excluded; the previously deferred CSS route split is unchanged.


## Prior release — tasks 02, 05, 06, 07 completed

Production deployment `dpl_A2fid8HLAzvY8s7z6RkYWWRu782c` is READY at
https://englishvocab-ten.vercel.app in sin1. The final 100-answer run on Node 22
measured p50 174.5 ms, p95 267.9 ms, max 576 ms; 100/100 were ≤1000 ms under the
documented single-user mobile/CPU/network profile. All requests confirmed the
sin1 serving region and the combined progress-state read. Production notebook
smoke checks verified 50-row pagination, 100 due before review and 0 due after.
Fixtures were cleaned. Report:
`docs/performance/review-latency-production-phase567-2026-12-04.json`.

The earlier iad1 run measured p95 3709.3 ms. Region placement provided the main
latency reduction. Task 05 reduces command count; this run does not establish a
separate latency improvement for it (the sin1 run before 05 had p95 255.6 ms).
Task 07 local query improvements do not establish a production notebook p95.
Cold starts were not forced; first-answer/steady/idle groups are reported
separately. Existing exact counts and substring search still scale with account
metadata. No GitHub required performance check has been configured.

## Historical checkpoint paused by user — 2026-12-04

The user stopped further optimization/benchmarking and requested commit/push.
Task 04 was deployed READY to production as
`dpl_5fwnMJMA76e3oF1d4UZ3B7c6jZDS`. The completed 100-answer production baseline
on `iad1` measured p50 2475.9 ms, p95 3709.3 ms, max 4057.8 ms, and 0/100 under
1000 ms. It includes 89 steady answers, the first answer, and 10 answers with at
least six seconds of idle before typing. The synthetic account, progress,
study sessions, receipts, and auth session were removed; cleanup verified no
fixture user or progress remained. Raw timing evidence is in
`docs/performance/review-latency-production-iad1-2026-12-04.json`.

MongoDB hello reported AWS `AP_SOUTHEAST_1` (Singapore). Runtime spans showed
about 213 ms for each DB operation. The user then authorized region optimization.
`vercel.json` now declares `regions: ["sin1"]`; pool size and idle timeout remain
unchanged. Deployment `dpl_DiqEX8L66KoPQLsMwnP7BMrsNakp`
(`https://englishvocab-blqwbswpk-hoangs-projects-760a5f48.vercel.app`) had already
been submitted before the stop request and was BUILDING at the checkpoint.
Its serving region, final state, and post-change latency have not been verified.
No second production benchmark was started. The production p95 ≤1-second goal
remains unproven; task 05 has not been implemented. Task 09 remains excluded.


## Request caching

- Concurrent identical GETs share a request. Page resources remain fresh for 30 seconds, retain stale data for up to five minutes, and are bounded to 24 entries.
- Mutations invalidate relevant scopes before dispatch and after settlement, so an overlapping response cannot refill the affected cache with older data.
- Review answers invalidate dashboard, progress and notebook data. Learning also invalidates topic progress. Session drafts/pause/resume preserve unrelated data.
- Settings invalidate settings only. Personal-entry/transfer writes invalidate notebook, dashboard, progress and topic progress. Authentication and unrecognised writes retain conservative full invalidation.
- Shared catalogue entries are independent of personal progress. Logout and unauthorised responses still clear all account cache.

## Review sessions

Action responses include `reviewDisabled`; the frontend consumes the POST response without another session GET. Review creation reads an indexed `(nextReviewAt, entryId)` cursor in bounded batches and resolves only those candidates. Only selected personal entries receive transaction locks. If many candidates are disabled or belong to another collection, additional batches are still required. Grading, receipt idempotency and progress writes remain on the server.

## Notebook

The UI uses `/api/notebook/list`: 50 compact rows per page, without examples, pronunciation or provenance. It caches each page/filter combination; search is debounced by 300 ms. Filtering runs on the server across the complete notebook, not just the visible page. Pagination bounds the response and rendered DOM, while exact totals/filtering still require examining matching account metadata.

`/api/notebook/entries/:entryId` loads a full entry only on expansion and checks account ownership. Counts refer to all filtered rows, even when a group has no rows on the current page. Exports keep the full original format.

The optional Reading panel loads a compact headword index on opening. Unknown words continue directly to the external dictionary; matching saved words load only their own detail. The full notebook is not loaded just to read text.

## Dashboard statistics

MongoDB aggregates levels and due counts instead of returning every progress document to Node. Disabled preferences join only their relevant progress. The next enabled future review is selected through the date index. These reads still cost database work and are not a substitute for measured production query plans. The existing graph presentation is unchanged.

## Static delivery

React lazy imports split workspace pages and optional notebook tools into content-hashed chunks. Vercel serves hashed chunks with immutable caching. The build still produces `/app.js` and `/app.css` for the existing HTML entrypoint. Production builds minify as before.

The website uses 640px/320px WebP mascot variants. The extension uses the small variant. The original PNG remains available for email-client compatibility.

## Deployment

Deploy frontend and API together because the frontend consumes the new notebook endpoints and review response contract.

Apply additive indexes through the existing database preparation command against the intended environment:

```sh
npm run db:prepare
```

This command modifies database indexes and is separate from build. New indexes support review cursor ordering, disabled preferences, active capture IDs and case-insensitive saved-word lookup. Existing indexes are retained.

Build commands (do not launch the application):

```sh
NODE_ENV=production npm run build
npm run build:server
npm run build:extension
```

Source changes do not establish a percentage load reduction or concurrent-user capacity. Assess request counts, payload sizes, API latency and MongoDB documents/keys examined in the deployed environment before making those claims.

## Review answer rollout — 2026-12-04

Study reads now project at most the current and next item, batch size and
session metadata for both learning and reviewing. It updates feedback/phase/version/draft using a version-checked `$set`
instead of transmitting the entire immutable batch back to MongoDB. Review
pause/resume/next and early finish also patch metadata. The existing transaction,
receipt replay and progress version checks still govern successful responses.
The command count is unchanged; smaller payloads alone do not establish a
production latency improvement.

`Server-Timing` on API JSON responses and the `timing` field of `api_request`
logs expose fixed stage names, durations and counts:

- `db_connect`: entrypoint connection initialization, before Express observation.
- `auth_session`, `auth_user`: session load and account validation.
- `review_*_read`, `review_*_write`: operations in the answer transaction.
- `review_attempt`: transaction callback, counted again for each driver retry.
- `review_transaction`: complete transaction including commit/driver retries.
- `db_checkout`, `db_checkout_failed`, `db_connection_ready`: Mongo driver events
  when attributed to the current async request context. These are diagnostic
  samples, not a complete census of process-wide pool activity.

Stage durations overlap. Do not add checkout, individual operations, attempt and
transaction together. `review_transaction - review_attempt` is driver/commit
and other time outside the callback, not an exact standalone commit timer.
`counts.review_attempt > 1` indicates transaction callback retries. Existing
`durationMs` starts in Express; `timing.durationMs` includes the entrypoint's
connection wait, but neither includes module loading or platform queueing before
handler invocation. Header values are captured before response serialization
and session touch/write on response completion; finish logs cover the response
lifecycle. No command bodies, answers, cookies or DB addresses are recorded.

On the browser, two bounded local User Timing histories are available:

```js
performance.getEntriesByName('review-answer-response')
performance.getEntriesByName('review-answer-feedback')
```

The first measures the submit action through response handling (including failed
requests, with a `success` boolean in `detail`). The second measures through the
next animation-frame callback after feedback commits to the DOM. It is a useful
render timing proxy, not a guarantee of pixels having painted. At most 20 entries
per name are retained, cleared on the next sample. Measurements are not uploaded.

Before changing the Vercel region or Mongo pool, collect authenticated answer
traces from a test account, compare immediate requests with 5/10/30-second pauses,
and verify the database's actual region. Pool size and idle timeout have not been
changed in this rollout. Deploy frontend and backend together; no database
migration or index change is required. The public landing page continues waiting
for the login check, per the user's decision to omit PERF-09.

Local verification covers mocked service tests, browser fixtures, and a disposable
local MongoDB replica set exercising the actual read projections, transaction
rollback, concurrent duplicate requests, and version checks. It does not prove
production p95.

Verification for this rollout: FE/BE TypeScript and builds passed; 92 unit/service
checks passed; the mobile Chrome motion/confirmed-feedback scenario passed with
mock APIs at 4× CPU slowdown. In the synthetic 100-item session fixture, the
session update document is 440 bytes versus 99616 bytes for the previous full
session document. This comparison concerns only the session write payload; it
is not the total API payload, real content size or a latency percentage. A
read-only MongoDB synthetic aggregation confirmed the projection expression.
Production answer latency still requires deployment and authenticated measurement.


## Task 04 completion — study session reads and writes

All persisted study-session updates now use field patches, including learn
answer, front/recall, pause/resume, draft, skip, review answer/next and finish.
Skip patches only `items.<original-index>.skipped`; the snapshot entries are
preserved. The transient `itemOffset`, `itemCount`, and `skippedCount` fields let
views show the full batch totals and correct item at any index. They are not
written into stored sessions. Creation still inserts the full immutable batch.
A check for an existing active session projects only its ID.

The read window includes the next item so answering or skipping can advance
without another session query. Reads use the existing ID/user filters and the
existing session-index strategy; this task does not combine DB operations or
change pool settings/regions.

Run the real database integration checks with MongoDB `mongod` installed:

```sh
npm run test:study-integration
```

This test starts a disposable replica set bound to loopback, uses a temporary
directory, inserts synthetic fixtures, and shuts down and removes its own files.
It overrides database settings before importing application modules and never
uses the configured Atlas database. It covers non-zero indices, learned/skipped
counts, drafts, pause/resume, last-item transitions, early finish, retry after
advancing/completion, two concurrent identical answers, and real rollback on a
session write failure. A 100-item fixture reads 2198 BSON bytes instead of 99159;
this is payload evidence rather than a production latency result.

## Repeatable end-to-end local benchmark

Run `npm run test:review-performance` with `mongod` and Chrome installed. The
command builds a production frontend, starts Express and a disposable MongoDB
replica set, creates a synthetic account and 100 due words, and measures 100
sequential real browser submissions. API auth, session storage, grading,
transaction commit and feedback rendering are real. No API routes are mocked.
It also confirms each receipt is visible outside its transaction after the
response. The temporary database and account are removed with the replica set.

The fixed profile is mobile viewport 390×844, 4× browser CPU slowdown, CDP network
latency 80 ms, download 5 Mbps/upload 1 Mbps, one user, and DB on loopback. Login,
session creation and page loading precede the measured sample. All 100 answers,
including the first, contribute to nearest-rank p95. This is a warm local session,
not a cold-start or concurrent-capacity trial. The metric ends at the next frame
callback after DOM commit, rather than measuring screen presentation directly.

On 2026-12-04 this profile achieved p50 124.8 ms, p95 129.5 ms, max 369 ms;
100/100 answers were under 1000 ms. API p95 was 42.36 ms. See
`docs/performance/review-latency-local-2026-12-04.json` for all samples and stage
summaries. The host ran Node 24.11.1, whereas the configured production engine is
Node 22.x. These results are local evidence only; production regions, DB network,
host scheduling, and Vercel cold starts remain unmeasured.

Task 05 decision: do not implement additional query consolidation on the basis
of this local run. Local DB/transaction processing is comfortably within the
budget. An authenticated deployed trace is still required to decide whether
production needs task 05 or an infrastructure change. The production SLO remains
unverified until at least the same sample size/profile is measured on the actual
deployment, including a separately reported cold-start group.


## Node 22 recheck and deployed version verification

On 2026-12-04 the benchmark and all 92 tests plus replica-set integration checks
also passed on Node 22.23.5. The same 100-answer local profile achieved p50
122.9 ms, p95 182.8 ms, max 375.8 ms and 100/100 under one second. API p95 was
81.14 ms. Raw samples are in
`docs/performance/review-latency-local-node22-2026-12-04.json`. This run resolves
the local Node engine mismatch, but remains a local result.

The Vercel connection is now authorized for project `englishvocab`
(`prj_PKz4pmd104NDrV8E59ZV2AILasgX`). The production alias
`englishvocab-ten.vercel.app` was verified to resolve to deployment
`dpl_4N6wR79EkCNwLVtjd8YCCF54Lvef`, READY, commit
`b191870e5097aaaa51f30594b5c96a8608ce5af3` from `main`, created at
2026-11-24 20:18:47 Asia/Ho_Chi_Minh. Vercel reports region `iad1`.
This deployment predates task 04. A public read of the actual imported
`/chunks/ReviewSessionPage-LXFUQO7Y.js` found neither new timing name, and
`/api/health` returned no Server-Timing header. The task 04 working tree still
needs deployment before its production SLO can be tested. No deployment or
production benchmark writes have been performed by this audit.

## Tasks 02, 05, 06, 07 — 2026-12-04 follow-up

The Singapore deployment was verified READY on production (`sin1`, Git deployment
`dpl_EvoBWPKtpivyL1MjLgowp2B9tk9M`). The same dataset fingerprint and profile as
the `iad1` baseline achieved p50 176.1 ms, p95 255.6 ms, max 563.2 ms and 100/100
under one second. The first answer took 335.8 ms; steady p95 was 240.3 ms and
idle-6s p95 308.6 ms. These are single-user measurements with the documented
network/CPU profile, not a global traffic or forced-cold-start guarantee. Raw
samples: `docs/performance/review-latency-production-sin1-2026-12-04.json`.

Task 05 combines the progress read and disabled-preference read in one indexed
aggregation under the same transaction. A new successful answer performs six
DB operations plus commit instead of seven plus commit. The transaction,
idempotent receipt, version checks, and server grading remain authoritative.
The lookup uses `userId_1_reviewEnabled_1_entryId_1` with zero collection scans
in the real replica-set integration fixture. Do not add overlapping timing
stages together or treat a reduced command count as a measured latency percentage.

Task 06 adds an explicit regression command, `npm run test:review-regression`.
It runs real transaction checks, the local p50 ≤500 ms/p95 ≤1000 ms profile,
and mobile browser tests. The browser holds an answer response, verifies no
correct/incorrect feedback appears before confirmation, verifies a second form
submission does not produce a second POST, and checks the pending UI acknowledges
within 100 ms at 4× CPU slowdown. This command is available to run; it has not
been wired to required GitHub checks. The existing popover test now waits for
resize/scroll settlement to avoid a false close during assertions.

Task 07 carries compact personal entries through the union/group instead of
looking them up again. Preference joins run after scope/metadata filters in the
count branch and after pagination for rows, except due-only queries which need
preferences before pagination to preserve exact results. Exact all/scope/filter
counts, Vietnamese search, review-enabled counts, and the 50-row API remain.
`npm run test:notebook-integration` compares against frozen pre-change behavior
at 100/1000/10000 items over 13 query cases, including deleted entries, duplicate
membership, foreign-owner entries, due-only and empty intersections.

One local 10000-item run measured the first page at 1223→761 ms, text search at
1205→530 ms and personal scope at 1184→372 ms. For an absent search, explain
removed the personal-entry lookup and skipped preference joins for zero matches;
shared metadata still examines 10000 documents. These are local fixture query
measurements, not production p95. Exact counts still require account metadata
work and substring search is not index-backed; a materialized read model or
search index remains a possible later step if production cardinality requires it.

Release verification note: API-created deployments initially inherited the
project's legacy `iad1` default instead of the expected file-based setting. That
release was replaced by the previously verified Singapore deployment, and the
project default was explicitly set with `resourceConfig.functionDefaultRegions`
to `["sin1"]`. The replacement 05–07 deployment
`dpl_A2fid8HLAzvY8s7z6RkYWWRu782c` is READY in `sin1`; the production health
response was also verified as `hkg1::sin1` with a 125 ms initialization span.
The one API PATCH containing both legacy and modern region fields was rejected;
the corrected PATCH used only the modern field. No pool sizes/timeouts changed.

The complete regression command passed on Node 22.23.5: local p50 110.4 ms,
p95 127.3 ms, max 175.5 ms over 100 answers, transaction integration and mobile
browser checks. The local notebook integration also passed on Node 22:
100/1000/10000 entries, 13 cases per size. In that run first-page query time
was 1298→731 ms. These local figures are kept separate from production results.

## Release 08 / 10 / 11 — 2026-12-04

Task 09 remains excluded. Task 08 returns a `TopicSummary` without `entryIds`;
progress and topic positions are restricted to IDs in the selected collection,
using the existing owner/entry and owner/topic indexes. Only the public catalogue
is cached; counters are read per request. The frontend now requests a separate
`/api/library/topics/:id/preview` DTO (id/headword/POS/meaning). The full-entry
endpoint and entry details/study contracts remain available unchanged.

A real isolated Mongo replica-set test verifies ready-only ordering, missing and
draft entries, account isolation, position/learned updates, and private no-store
summaries. Adding 10,000 unrelated progress rows and 1,000 unrelated positions
leaves the result unchanged. Covered progress query: 0 documents examined and
3 keys examined; positions: 1 document examined. In this deliberately small
fixture summary JSON decreases 173→130 bytes and preview JSON 1786→241 bytes.
These are fixture payload sizes, not a production percentile claim.

Task 10 keeps the existing Zod schemas and server/extension builds. A browser-only
esbuild plugin reduces Zod's locale namespace to English; this avoids the
namespace export retaining unused translations. The compiled-browser validation
parity test compares parsed output and complete validation issues with the
original schema for valid, malformed, unknown-field and refinement cases.
The final metafile includes only the English locale. No dependency upgrade or
Mini API migration is needed for this change.

Production-build comparison: total JS 875866→614734 bytes; sum of independently
gzipped JS files 236889→197798 bytes. The shared validator chunk decreases
453825→192676 bytes. Local V8 parse-only median over all JS outputs (15 passes)
is 17.23→10.59 ms. This is Node/V8 module construction, not browser execution or
initial-page transfer. Browser profile: guest, auth mocked, 390×844, 4× CPU,
80 ms added latency, 5/1 Mbps, five cold runs per build. Welcome LCP medians
1608→1592 ms are effectively unchanged; optional Zod tools are lazy-loaded.
Raw evidence: `docs/performance/frontend-delivery-2026-12-04.json`.

Task 11 hashes both entry JS and its CSS bundle under `/assets`, uses esbuild's
metafile to generate matching HTML and an asset manifest, and keeps HTML and
manifest revalidated. Only hashed assets/chunks receive year-long immutable
cache headers. Tests verify same-source rebuild stability, changed CSS producing
a new URL referenced in both HTML documents, and referenced asset existence.

CSS coverage on the guest mobile view is about 19.0%; CSS stays 136428 bytes
(27608 gzip). Route splitting is deferred: base selectors and cross-route
overrides in design-match/ui-refresh make moving individual files alter the
cascade without further selector isolation. CSS remains render-blocking in its
original order, protecting existing layout, forest backdrop and mascot. Five
runs per version have identical CLS (1.3981, including the existing auth-to-public
shell transition); this change does not fix that existing shift. All runs have
styles ready and no horizontal mobile overflow. Do not claim a CSS byte or LCP
improvement for this release.

Validation commands: `npm run check`, `npm run typecheck:server`,
`npm run test:library-integration`, `npm run test:frontend-delivery`.
Navigation fixtures now follow the current paginated notebook API, account menu,
no-due dashboard and retained workspace tab. Browser tests cover desktop/mobile,
reduced motion, server-confirmed review, preview reuse and account cache changes.

Final local release checks passed on Node 22.23.5: 93 unit tests, FE/BE typecheck,
lint, 10 frontend delivery/navigation/motion checks and the real Mongo topic
integration check. Browser fixtures wait for responsive reflow and follow the
current no-stale-rows notebook behavior; no product auth/landing logic changed.
Production smoke can be invoked explicitly with
`LIBRARY_SMOKE_ALLOW_WRITES=1 node --import tsx scripts/smoke-library-production.mjs`;
it creates and removes only its own generated fixture account/progress/session.

Production verification completed: deployment
`dpl_4fYcBR5EZTVR5ps8JAPa8ZWR9jQY` is READY from commit `3749c60`;
`englishvocab-ten.vercel.app` maps to it. Health returns HTTP 200 and sin1.
HTML remains `public, max-age=0, must-revalidate`; both hashed entry assets return
HTTP 200 with `public, max-age=31536000, immutable`. Prior production fixed-name
entry assets were revalidated, so no fixed URL received immutable caching.

All three library collection checks passed on production with a generated
account: 200 IELTS topics, 200 Daily topics and 100 Idioms topics. Selected-topic
preview/full JSON sizes: IELTS 1270/14224 bytes, Daily 1142/13111, Idioms 752/16964;
ready-entry order and compact fields match the full-entry endpoint. Newly written
fixture progress immediately changes learned/processed from 0 to 1. The fixture
account, progress and auth session were removed. Evidence:
`docs/performance/library-delivery-production-2026-12-04.json`.
Guest mobile screenshots before/after have identical SHA-256 hashes.

## Release 12–16 — implementation and local verification

Production rollout completed; the following results are local unless labelled
production. Task 09 remains excluded. This release preserves server grading,
transactions, receipt idempotency and the installed extension's protocol 1.

### 12 — Workspace bootstrap

`GET /api/workspace/bootstrap` authenticates once and reads settings plus compact
active-session metadata (id/index/phase/total) concurrently. The unique active
session index ensures one pending mode per user. Both launchers share this request
and a 15-second completed-read cache that bridges parent/lazy workspace mounting.
Study/settings writes invalidate it before/after dispatch; manual reload forces a
new generation. Settings and full session/detail endpoints remain independent.
Browser verification expects one bootstrap and zero initial settings/learn-active/
review-active requests, replacing those three initializer requests. Auth gating
and public landing behavior are unchanged.

### 13 — Indexed review eligibility

Progress stores derived `queueSchema`, `reviewEnabled`, `collectionId` and
`queueReady` fields. Learn/enroll/toggle changes update the derived state in the
same transaction. Personal edits refresh readiness; deletion removes progress;
supported catalogue publishers refresh affected progress and bump catalogue
version in their transaction. Original progress/receipts remain authoritative.

An account with any unmigrated progress uses the original queue/summary path.
`npm run db:migrate:queue` backfills in bounded, retryable transaction batches;
re-running resumes safely. New indexes filter enabled collection candidates
before full entries are hydrated. Date/id ordering and no-due behavior are
preserved; only selected personal entries receive locks.

In a 10,000-row fixture with 99% disabled and 99% outside the selected collection,
the eligible query examines 1 key/1 document. With 100 eligible selected-collection
words, 10/100-word batches examine 50/100 documents respectively, preserving the
expected order. These bounds apply to the tested ready-entry datasets; malformed
or unmigrated data can still require the fallback scan.

### 14 — Dashboard and index inventory

Migrated dashboards compute counts with covered level/enabled/date indexes and
no preference lookup. Time is supplied per request, so a future word becomes due
without a cache invalidation job. Level counts still scan O(N) index keys; no
constant-time materialized counters are claimed. Real executionStats show zero
documents fetched for due and level counters (10,000 keys for levels).
Differential tests cover 100/1,000/10,000 rows, due-time boundaries, toggles,
enrollment, deletions, account isolation and migration concurrent with a toggle.

Production before rollout had 68 progress rows, all unmigrated. The index inventory
and usage snapshot is stored in `scaling-production-before-2026-12-04.json`.
Existing indexes are retained; low traffic and one snapshot do not justify
removal. New progress indexes, TTL indexes and catalogue version initialization
were applied successfully by `db:prepare`; declaration alone is not the evidence.

### 15 — Snapshot and account export

Public catalogue JSON is validated/encoded once per published version per warm
instance and cached for at most 30 seconds as a defensive bound. Supported
insert-only publishers bump `library_versions` atomically with inserts; manual
catalogue edits must bump that version too. Personal data is never cached across
requests. Both sources are iterated in batches, each entry is validated and
encoded once, and the route sends the already-encoded response. Wire format stays
protocol 1: this reduces repeated DB/validation work, not full-snapshot transfer
bytes. The existing 20,000-entry/8,000,000-byte limits remain in force.

Snapshot sequence writes are per owner, floored by the legacy global version for
compatibility, so different users no longer contend on a global counter. Same-owner
concurrent versions remain monotonic. Tests verify exactly 8,000,000 bytes passes,
8,000,001 fails, 20,000 entries passes, 20,001 fails, concurrent owners, duplicate
IDs, fresh personal deletes and catalogue-version invalidation.

Account export keeps the existing JSON format/data but streams full rows from
Mongo cursors with HTTP backpressure and closes cursors on cancellation. Shared
rows now have stable entry-ID order; personal rows retain createdAt order. This
avoids a full account-sized Node array; Mongo joins/grouping still do work
proportional to membership and use allowDiskUse where supported. The protocol-1
snapshot still holds a bounded encoded payload and public cache in memory; no
universal RSS bound under arbitrary request concurrency is claimed.

### 16 — Shared service limits

MongoDB now coordinates auth/example quotas, per-key example jobs, cache and 16
provider leases across instances. No Redis/infrastructure subscription was added.
Quota windows remain anchored at the first request; successful logins refund
their original window only. IP normalization, endpoint limits, error payloads,
credential checks and authVersion behavior remain unchanged. Storage errors fail
closed. TTL deletion is asynchronous; expiry is checked explicitly in code.

Example keys include model plus schema/prompt version. Positive cache TTL is six
hours; null results live 30 seconds; successful writes trim the cache to 500
records. Provider errors release jobs/leases in finally; crashed invocations lose
their lease after 30 seconds. The provider itself retains its 8-second timeout.
Request timing records cache hit/miss, capacity rejection and provider duration;
no dollar-cost estimate or paid production generation is claimed.

Two independent middleware instances share a three-failure test login quota;
40 concurrent increments are atomic; 32 competing requests acquire exactly 16
leases. Same-key calls generate once, model changes/expiry isolate cache entries,
and timeout/failure releases capacity. These are Mongo integration tests with a
mocked provider, not an observed multi-instance Vercel load test.

### Validation and rollback

Commands: `npm run check`, `npm run typecheck:server`,
`npm run test:frontend-delivery`, `npm run test:scaling-integration`,
`npm run test:study-integration`, `npm run test:review-performance`.
Raw local evidence: `docs/performance/scaling-local-2026-12-04.json`.

Rollout: apply `db:prepare`, deploy synchronized writers, let old invocations drain,
then run `db:migrate:queue`. The migration CLI records authoritative-field hashes
and remaining unmigrated rows. If older writers are restored, run
`db:migrate:queue -- --refresh` before returning to the optimized read path, since
old writers do not maintain queue metadata. During a partial migration the
account falls back to the original behavior. No progress level/schedule field is
rewritten by the migration.

Final local checks: 94 unit tests, FE/BE typecheck, lint, 10 frontend delivery/
navigation/motion checks, study transaction regression and all three scaling
integration suites pass on Node 22.23.5. The unchanged review timing profile over
100 local real-DB answers measured p50 109.7 ms, p95 114.6 ms, max 155.7 ms;
100/100 under one second. This is a regression check, not production evidence.
Raw timing: `docs/performance/review-latency-local-phase1216-2026-12-04.json`.


Production snapshot smoke exported 4435 shared entries (6,138,028 snapshot bytes).
First/subsequent API call totals were 1444/827 ms; they include transfer/client
JSON parsing and do not prove cold-start or per-instance cache-hit performance.
Same-owner snapshot versions increased while the legacy global counter did not
change. The streamed account export returned exactly the fixture's 20 rows with
internal queue metadata excluded. No paid example-provider request was made.
The source release is deployed; subsequent evidence-only commits do not change
application behavior. GitHub required CI/performance gates remain unconfigured.
