# Frontend and API load improvements

## Checkpoint paused by user — 2026-12-04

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
