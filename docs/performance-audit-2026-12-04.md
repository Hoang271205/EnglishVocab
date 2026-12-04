# Audit performance FE + BE — 04/12/2026

Phạm vi: EnglishVocab, branch `feature/idioms`, commit `49239f9c389d1158305f197b6483392f0f1dc641`. Working tree sạch khi bắt đầu. Audit tạo báo cáo, không sửa logic ứng dụng, cấu hình triển khai hay database.

Ưu tiên người dùng: trên website Vercel, bấm **Kiểm tra** khi ôn từ mất khoảng **2–3 giây, gần như mỗi từ**. Đây là quan sát của người dùng, chưa phải phân vị latency được đo.

## Kết luận để quyết định

1. Ưu tiên đo và tối ưu đường đi browser → Vercel → MongoDB → commit → feedback. Code FE hiện gửi một POST và dùng luôn phản hồi; không có GET nối tiếp sau một câu trả lời thành công.
2. Health check thực tế đã chậm ngay cả ở hai lần gọi liền sau: 938 ms và 763 ms. Header chứa `hkg1::iad1`; cần đối chiếu vùng MongoDB trước khi chọn vùng function. Chưa xác nhận Atlas region, Vercel settings hay commit thực tế đang deploy.
3. Pool trên Vercel có `maxPoolSize: 3`, `maxIdleTimeMS: 5000`. Cần kiểm chứng kết nối bị đóng/tạo lại giữa các từ và thời gian chờ pool; không tăng pool hoặc idle timeout theo cảm tính.
4. Một lần chấm mới bình thường có 7 thao tác DB tuần tự trong transaction rồi commit, ngoài đọc session đăng nhập và kiểm tra tài khoản. Ghi lại toàn bộ session chứa tối đa 100 mục làm tăng dữ liệu gửi đến DB.
5. Các việc giảm CSS, bundle, tải notebook giúp trải nghiệm chung nhưng chưa có bằng chứng giải thích 2–3 giây trên từng lần Kiểm tra. Xếp sau đường chấm đáp án.

## Bằng chứng và giới hạn

### Đo trực tiếp website công khai

Đọc tuần tự, không cookie, không đăng nhập, không gửi đáp án, không load test. Client Node tại môi trường audit, thời gian tính từ trước fetch đến đọc xong body. Không đại diện thiết bị/mạng của người dùng; 3 mẫu không đủ tính p95 hay khẳng định cold start.

| Endpoint | HTTP | Thời gian toàn bộ | `x-vercel-id` — phần vùng | Ghi chú |
|---|---:|---:|---|---|
| `/` | 200 | 658 ms | `hkg1` | CDN HIT, HTML 479 byte |
| `/api/health`, lần 1 | 200 | 4453 ms | `hkg1::iad1` | DB connected |
| `/api/health`, lần 2 | 200 | 938 ms | `hkg1::iad1` | DB connected |
| `/api/health`, lần 3 | 200 | 763 ms | `hkg1::iad1` | DB connected |

Request ID để đối chiếu log: `41a36b0d-23ee-4744-bd79-700d2f218567`, `d17d6053-aa54-4cf3-ace3-5aba7d50285c`, `1c88fc5f-c5cd-4f42-afba-80e510d0037d`.

Không có `Server-Timing` trong các phản hồi này. Theo source local, health chạy `db.command({ping: 1})` trước middleware session; nó không tái hiện đường xác thực/transaction của answer. Vì vậy không lấy timing health thay cho timing answer.

Vercel mô tả `x-vercel-id` chứa vùng request đi qua và vùng thực thi function; `iad1` là Washington, D.C. ([headers](https://vercel.com/docs/headers/response-headers#x-vercel-id), [regions](https://vercel.com/docs/regions)).

### Đo build production tại máy audit

Dùng esbuild với cùng entry/options production của `scripts/build-frontend.mjs`, `write:false`, thêm metafile; không ghi đè `dist`. Gzip/Brotli tính offline, không phải số byte đã truyền trên CDN. Đơn vị dưới đây là byte, không phải KiB.

| Tài nguyên | Minified bytes | Gzip bytes |
|---|---:|---:|
| `app.js` | 222981 | 70137 |
| Toàn bộ static JS dependency của entry `main.tsx`, 14 file | 260495 | 86025 |
| `app.css` | 136428 | 27608 |
| Chunk Zod dùng bởi editor/reading/IPA | 453825 | 93390 |
| Tổng mọi output JS + CSS, gồm cả lazy routes | 1011770 | Không dùng tổng này làm initial transfer |

Trong chunk Zod, 453767 byte đến từ Zod, 263831 byte từ các locale. Chunk này **không nằm trong static dependency của entry hoặc review page**. Không quy nó thành nguyên nhân chậm mỗi lần chấm.

### Kiểm tra nền

- PASS: TypeScript FE và BE (`npm run typecheck`, `npm run typecheck:server`).
- PASS: build production in-memory theo options hiện tại.
- PASS: 27 test chọn lọc về API client, resource cache, request observation, review queue và study draft. Lần đầu 26 pass, 1 bị sandbox chặn `listen EPERM`; chạy lại riêng test đó với loopback được phép thì pass.
- Review queue tests mock collection/transaction; đây không phải integration test MongoDB hoặc benchmark server.
- Microbenchmark synthetic local: 10000 lần `validateClozeAnswer` + `gradeAnswer` với đáp án `environment`, khoảng 23,8 ms tổng, 0,00238 ms/lần trung bình. Chỉ cho thấy phép xử lý chuỗi nhỏ trong mẫu này; không thay thế profile production.
- Chưa đo: POST answer có đăng nhập, click-to-feedback trên browser thật, query explain/index đang tồn tại, DB RTT/CPU, pool wait/reconnect, transaction retry/commit, concurrency capacity, LCP/INP/CLS thực tế.
- Chưa chạy: toàn bộ test suite, lint, load test, test UI. Không khẳng định hệ thống đã đạt SLO hoặc có thể phục vụ một mức RPS cụ thể.

## Đường đi của nút Kiểm tra

`ReviewQuestionCard → useOnlineReviewSession.submit → reviewApi.submit → POST /api/study/review/:sessionId/answer → Mongo session store → requireAuth → submitReviewAnswer → commit → apply(result.session) → ReviewFeedbackCard`.

Nguồn: `src/frontend/features/reviewing/ReviewQuestionCard.tsx:37`, `useOnlineReviewSession.ts:131`, `review.api.ts:87`; `server/src/app.ts:50`, `server/src/middleware/require-auth.ts:8`; `server/src/modules/study/review-service.ts:351`.

Đường chấm mới bình thường trong `submitReviewAnswer`:

1. Đọc study session (line 361).
2. Đọc receipt chống trùng (374).
3. Đọc trạng thái tắt ôn (408).
4. Đọc progress và kiểm tra version/due time (424).
5. Tính đúng/sai và lịch ôn trong bộ nhớ (448–456).
6. Update progress (472).
7. Insert receipt (489).
8. Replace toàn bộ session (505).
9. Commit transaction, sau đó mới trả kết quả.

Bỏ bước tính trong bộ nhớ, đây là **4 read + 3 write + commit**. `reviewView` ở trạng thái feedback bình thường không đọc preference hoặc aggregate tổng kết nữa; không đề xuất xóa một query không chạy. Các nhánh retry/complete có đường đọc khác.

Không thấy AI/dictionary được gọi trong đường chấm. Timer 8 giây của `useAsyncAction` chỉ bật thông báo chậm, không trì hoãn kết quả. FE đã chặn double-click và không tự retry POST khi kết quả chưa rõ.

## Backlog ưu tiên

P0 = làm trước để xử lý triệu chứng người dùng; P1 = cải thiện trực tiếp có bằng chứng code; P2 = sau khi có baseline, tùy tần suất/độ lớn dữ liệu. Effort là ngày công ước tính, gồm kiểm thử cơ bản, không gồm thời gian chờ hạ tầng; không cộng dồn thành cam kết lịch.

### PERF-01 — P0 — Đo riêng toàn bộ đường chấm đáp án

- **Bằng chứng:** middleware chỉ log duration toàn API (`server/src/middleware/request-observation.ts:18`); `api/index.ts:13` đợi connectMongo trước khi vào Express nên thời gian khởi tạo DB không nằm trong metric đó. FE chưa có timing click → paint.
- **Task:** thêm span connect, session/auth, pool checkout, DB commands, transaction retries/commit và tổng handler; nối với request ID. FE đánh dấu click, response, render feedback. Thu thập 30–50 câu synthetic từ tài khoản test, phân biệt lần đầu, gọi liên tiếp và nghỉ 5/10/30 giây.
- **Tác động:** xác định phần nào thật sự chiếm 2–3 giây; tránh tối ưu sai tầng.
- **Effort/phụ thuộc:** 0,5–1 ngày; cần log/deployment và tài khoản test cho số đo có đăng nhập.
- **Nghiệm thu:** báo cáo p50/p95 answer và click-to-feedback; đủ breakdown network/handler/DB/paint; không log đáp án, cookie, nội dung tài khoản. Profile phải bao gồm cả thời gian trước Express.

### PERF-02 — P0 — Đối chiếu và đặt function gần database

- **Bằng chứng:** probe public `hkg1::iad1`; `vercel.json:1` không khai báo regions. Không suy ra MongoDB ở châu Á hoặc settings Vercel trống chỉ từ repo.
- **Task:** xác minh primary region của MongoDB và actual Vercel function region; benchmark colocated placement. Nếu cần chuyển vùng, làm trên preview/staging trước; chọn theo DB RTT và người dùng thực tế.
- **Tác động:** có thể giảm độ trễ của nhiều DB round trip trên mỗi câu, nếu hiện đang khác vùng.
- **Effort/phụ thuộc:** 0,5–1 ngày nếu chỉ đổi function; di chuyển DB cần kế hoạch riêng. Phụ thuộc PERF-01 và thông tin hosting.
- **Nghiệm thu:** đo RTT function→DB, answer p50/p95 trước/sau trên cùng dữ liệu và mạng; deploy region được xác nhận bằng log/header. Nếu hiện đã cùng vùng thì đóng task với bằng chứng, không di chuyển mù.
- **Cơ sở:** [Vercel khuyến nghị function gần data source](https://vercel.com/docs/functions/configuring-functions/region).

### PERF-03 — P0 — Kiểm chứng pool churn giữa hai từ

- **Bằng chứng:** `server/src/database/mongo.ts:5`: pool 3, min 0, idle 5000 ms trên Vercel, có `attachDatabasePool`; chưa đặt `waitQueueTimeoutMS`.
- **Task:** đo connectionCreated/Closed, checkout wait, connection establishment và khoảng nghỉ thực của người học. Tuning idle timeout/pool/wait budget bằng A/B; giữ lifecycle integration với Vercel.
- **Tác động:** có thể tránh reconnect khi người dùng dành hơn 5 giây trả lời; giảm đuôi latency nếu pool đang thiếu dưới tải.
- **Effort/phụ thuộc:** 0,5–1 ngày; PERF-01. Chưa có bằng chứng 3 connection thiếu hoặc mọi từ đều reconnect.
- **Nghiệm thu:** benchmark nghỉ 0/5/10/30 giây và nhiều user; không tăng connection tổng vượt ngân sách DB; ghi nhận pool wait và lỗi timeout. Chỉ thay cấu hình khi dữ liệu ủng hộ.

### PERF-04 — P1 — Giảm payload và thao tác trên study session

- **Bằng chứng:** answer đọc session đầy đủ tại `review-service.ts:361`, ghi `replaceOne` tại 505; action cũng replace tại 330. `collections.ts:40` chứa entry/example/cells trong items; batch hỗ trợ tới 100 (`src/shared/studyOptions.ts:1`). Learn cũng replace (`learn-service.ts:263`, `:402`).
- **Task:** update các trường thay đổi bằng `$set`/`$inc` với filter version/active phù hợp; đọc metadata + item cần thiết bằng projection hoặc tách immutable snapshot khỏi mutable state. Giữ khả năng replay receipt và xem tổng kết.
- **Tác động:** giảm bytes DB wire, serialization và việc gửi lại items không đổi; không tự giảm số round trip nếu chỉ thay replace bằng update.
- **Effort/phụ thuộc:** 1–2 ngày cho review, thêm 1–2 ngày nếu lan sang learn; PERF-01.
- **Nghiệm thu:** so BSON command bytes ở batch 10/20/50/100; patch write không tỷ lệ với tổng items; test concurrent tabs, pause, next, finish, retry cùng attemptId, rollback và version conflict trên Mongo replica set.

### PERF-05 — P1 — Giảm DB round trip trong đường chấm

- **Bằng chứng:** 7 thao tác tuần tự + commit như trace phía trên; đa số truy vấn point lookup đã có `_id` hoặc compound index tương ứng trong source.
- **Task:** dùng profile chọn read có thể hợp nhất bằng aggregation/projection, hoặc điều chỉnh data model để truy xuất trạng thái cần thiết ít lượt hơn. Đo query plan/cost trước khi chọn phương án. Chỉ triển khai phần giảm latency thật sự.
- **Tác động:** giảm phần latency lặp qua mạng DB; ưu tiên sau placement/pool nếu hai phần đó chiếm đa số.
- **Effort/phụ thuộc:** 2–4 ngày; PERF-01/02/03/04.
- **Nghiệm thu:** giảm command count hoặc p95 với cùng độ đúng; vẫn atomic progress + receipt + phase, đúng lịch ôn, replay idempotent. Không cache đáp án POST hoặc bỏ transaction để đạt số đẹp.
- **Ràng buộc:** không dùng `Promise.all` cho các operations cùng transaction; [MongoDB Node driver không hỗ trợ parallel operations trong transaction](https://www.mongodb.com/docs/drivers/node/current/crud/transactions/).

### PERF-06 — P1 — Đặt budget và chống regression cho trải nghiệm Kiểm tra

- **Bằng chứng:** FE chờ phản hồi rồi apply tại `useOnlineReviewSession.ts:142`; `ReviewQuestionCard` đã có loading; chưa có phép đo paint hay performance gate cho flow này.
- **Task:** giữ feedback cập nhật trực tiếp từ response, đo render trên mobile; nếu paint là nút thắt, tối ưu đúng component. Tạo performance scenario và test integration cho answer/next, retry sau mất response và double-click.
- **Effort/phụ thuộc:** 1–2 ngày; PERF-01, xác nhận lại sau 02–05.
- **Nghiệm thu đề xuất, chưa đạt:** UI xác nhận thao tác trong 100 ms; click→kết quả server-confirmed p50 ≤500 ms, p95 ≤1000 ms trên môi trường/mạng test thống nhất. Báo riêng first request và warm requests; điều chỉnh target theo baseline. Không hiển thị đã lưu thành công trước commit.

### PERF-07 — P1 — Giảm lượng việc MongoDB cho notebook

- **Bằng chứng:** `server/src/modules/notebook/list.ts:118` hợp nhất progress/personal/receipt rồi group, 3 lookup, cuối cùng mới `$facet`/sort/skip/limit. Filter tìm kiếm dùng `$expr/$regexMatch` trên chuỗi ghép (70), không phải indexed search field. 50 rows chỉ giới hạn output.
- **Task:** explain theo data size, đẩy filter áp dụng được lên trước; tách đường list/counters nếu contract cho phép; thiết kế read model/index cho membership + compact metadata nếu cần. Cursor/keyset giải quyết deep paging nhưng không tự loại bỏ join/count toàn bộ.
- **Tác động:** giảm server CPU/DB work khi notebook lớn hoặc tìm kiếm thường xuyên.
- **Effort/phụ thuộc:** 3–5 ngày; PERF-01 và dataset 100/1000/10000 mục.
- **Nghiệm thu:** docs/keys examined, memory, duration, payload cho page đầu/cuối và mọi filter; kết quả/tổng đếm/search tiếng Việt giữ đúng. Nếu đổi exact-count UX phải quyết định rõ trước khi triển khai.

### PERF-08 — P1 — Thu gọn topic summaries và preview

- **Bằng chứng:** `library/topic-summaries.ts:41` tải mọi progress của user, 44 tải mọi vị trí topic; `...topic` trả cả entryIds. `library/router.ts:90` trả full entries cho preview trong khi `TopicDetails.tsx:65` chỉ hiển thị headword/POS/meaning.
- **Task:** summary DTO bỏ entryIds không dùng; giới hạn progress/positions vào collection/topic đang xem hoặc aggregate counters nếu có lợi. Thêm compact preview DTO riêng, giữ full entry cho học/chi tiết; không cache nhầm personal progress thành public catalog.
- **Tác động:** giảm payload, Node allocations và DB reads ngoài collection đang xem.
- **Effort/phụ thuộc:** 1–2 ngày; kiểm tra contract FE/extension trước đổi API.
- **Nghiệm thu:** payload trước/sau cùng topic; summary không trả field thừa; learned/processed và thứ tự từ chính xác sau học/skip/import. Số dữ liệu đọc không tăng theo progress của collection không liên quan.

### PERF-09 — Không triển khai theo yêu cầu người dùng — Trang giới thiệu

Quyết định 04/12/2026: giữ nguyên hành vi chờ kiểm tra đăng nhập. Không đưa task này vào các vòng triển khai.

- **Bằng chứng:** `src/frontend/App.tsx:36` chờ auth xong mới render WelcomePage tại 50; `useAuth.ts:37` gọi currentUser. Chunk Welcome chỉ được yêu cầu khi render lazy component.
- **Task:** render shell/public landing độc lập với auth, hoặc prefetch route đúng lúc nếu cần giữ hành vi redirect. Duy trì trạng thái đăng nhập chính xác và tránh nhấp nháy nội dung cá nhân.
- **Tác động:** trang giới thiệu không phải chờ DB/API chỉ để hiển thị nội dung công khai.
- **Effort/phụ thuộc:** 0,5–1 ngày.
- **Nghiệm thu:** làm chậm `/api/auth/me` bằng fixture; landing vẫn hiển thị; kiểm tra navigation cho guest/logged-in/reset-password và đo LCP trước/sau. Không tác động trực tiếp latency từng câu review.

### PERF-10 — P1 — Giảm bundle Zod của công cụ tùy chọn

- **Bằng chứng đo:** chunk 453825 byte, gzip 93390; 263831 byte locale. Import runtime từ `src/content/schema.ts:1`, `src/content/ipa.ts:1`, dictionary và translateSense. Chỉ tải khi dùng editor/reading/IPA.
- **Task:** kiểm tra import graph và entry exports, chọn locale tối thiểu; thử API tree-shakable như Zod Mini cho schema FE phù hợp hoặc chia schema. Giữ validation server đầy đủ, không thay schema bằng type assertion.
- **Tác động:** giảm transfer và parse/compile khi mở các công cụ này.
- **Effort/phụ thuộc:** 1–2 ngày; benchmark và compatibility test schema.
- **Nghiệm thu:** ghi chênh lệch gzip và parse time, không bundling các locale không dùng; cùng input hợp lệ/không hợp lệ cho kết quả tương đương. [Zod Mini dùng API khác, cần đánh giá thay vì đổi import cơ học](https://zod.dev/packages/mini).

### PERF-11 — P2 — CSS delivery và cache entry assets

- **Bằng chứng:** `src/frontend/styles.css:2` import styles toàn app; CSS production 136428 byte. `scripts/build-frontend.mjs:17` output app tên cố định; `vercel.json:20` immutable chỉ cho `/chunks/*`; `index.html:9` luôn tải `/app.css`.
- **Task:** audit CSS coverage và override, tách base/route CSS có loader đúng; hash entry JS/CSS và sinh HTML từ manifest nếu muốn immutable cache an toàn. Không gán immutable dài hạn cho tên app.js/app.css cố định.
- **Tác động:** giảm CSS parse/style và revalidation/transfer ở lần quay lại nếu số đo chứng minh có lợi.
- **Effort/phụ thuộc:** 1–3 ngày; snapshot responsive/reduced-motion để bảo toàn rừng nền, mascot và giao diện.
- **Nghiệm thu:** coverage, bytes, LCP, cache headers qua hai lần deploy; không stale entry/chunk mismatch, FOUC hoặc CLS tăng. Lazy JS không tự bảo đảm CSS đã tải, cần nối stylesheet đúng với output ([esbuild](https://esbuild.github.io/content-types/#css)).

### PERF-12 — P2 — Giảm số request khởi tạo workspace

- **Bằng chứng:** `useLearningLauncher.ts:12`, `useReviewWorkspace.ts:18` gọi learn active/review active/settings; `/api/settings` đồng thời đã được dedupe. `require-auth.ts:8` kiểm tra user cho từng protected request.
- **Task:** nếu waterfall cho thấy đáng kể, thêm bootstrap DTO gộp settings + active session metadata, preload workspace chunk có chủ đích. Tránh gộp mọi nội dung thành response khổng lồ hoặc làm mất cache độc lập.
- **Tác động:** giảm HTTP/auth/store work khi mở workspace; ít liên quan nút Kiểm tra sau khi trang đã tải.
- **Effort/phụ thuộc:** 1–2 ngày; PERF-01.
- **Nghiệm thu:** ít request/truy vấn lặp hơn, không duplicate settings request, giữ account isolation và refresh rõ ràng sau mutation.

### PERF-13 — P2 — Giới hạn chi phí chọn hàng đợi review theo collection

- **Bằng chứng:** `review-service.ts:159` lấy due theo batch/cursor, nhưng loại disabled và lọc collection sau khi resolve entries; vòng `while` có thể đi qua nhiều batch nếu ít từ phù hợp.
- **Task:** đo trường hợp 90–99% candidate sai collection/disabled; cân nhắc metadata collection/reviewEnabled trên read model và compound index. Thiết kế cập nhật đồng bộ cho toggles, import, delete; không tùy tiện giới hạn scan rồi bỏ sót từ hợp lệ.
- **Tác động:** tăng tốc Bắt đầu ôn ở tài khoản lớn, không phải logic chấm một câu đã tạo.
- **Effort/phụ thuộc:** 2–3 ngày; PERF-01/07 nếu dùng chung read model.
- **Nghiệm thu:** số candidate examined và thời gian chọn 10/100 mục ổn định; không thay đổi thứ tự đến hạn, không bỏ đói từ hoặc trả no-due sai.

### PERF-14 — P2 — Dashboard aggregates và index thực tế

- **Bằng chứng:** `progress/summary.ts:4` đã aggregate nhưng vẫn group theo toàn bộ user progress, join disabled, tìm future enabled; `progress/collections.ts:25` giữ cả index `(userId,nextReviewAt)` và index dài hơn cùng prefix.
- **Task:** lấy executionStats và index inventory trên staging; cân nhắc counters cho level/learned và tính due theo thời gian có invalidation đúng. Đánh giá index dư bằng usage/query plans trước khi bỏ.
- **Tác động:** giảm CPU/read amplification của dashboard và index write cost nếu tồn tại dư thừa.
- **Effort/phụ thuộc:** 1–3 ngày; PERF-01, fixtures nhiều kích thước.
- **Nghiệm thu:** số đếm đúng khi thời gian vượt due, thay level, toggle, xóa; query plan không regress. Không khẳng định index đã được apply chỉ vì có `db:prepare` trong source.

### PERF-15 — P2 — Snapshot/export tránh tải và validate lại toàn bộ dữ liệu

- **Bằng chứng:** `transfers/snapshot-service.ts:28` đọc shared + personal trong transaction, parse toàn bộ, stringify để đo bytes rồi response stringify tiếp; update một global counter tại 122. Giới hạn 20000 entries/8 MB. `notebook/router.ts:149` export cũng materialize toàn bộ.
- **Task:** catalog snapshot bất biến theo content version + delta personal theo user; phân trang/chunk hoặc job export với định dạng tương thích; loại global write contention bằng thiết kế version thích hợp. Đối chiếu cả extension consumer.
- **Tác động:** giảm heap/CPU, network và transaction retry khi nhiều user sync; không ưu tiên nếu ít dùng.
- **Effort/phụ thuộc:** 3–5 ngày, cần migration protocol tương thích.
- **Nghiệm thu:** test sát 8 MB/20000 mục và sync đồng thời nhiều user; dữ liệu đúng, bounded memory, resume/idempotency, không nhầm owner hoặc stale delete.

### PERF-16 — P2 — Quản lý tải external service qua nhiều instance

- **Bằng chứng:** dictionary có cache 500 mục, pending 16 và rate limit trong process (`dictionary/router.ts:15`); auth limiter cũng không cấu hình shared store. Đã có chống trùng trong một instance.
- **Task:** khi traffic yêu cầu, quota/concurrency dùng shared store hoặc provider controls; cache key gồm model/schema version, TTL rõ ràng. Đo chi phí và cache hit; không thêm Redis nếu chưa cần.
- **Tác động:** tránh tăng request/chi phí upstream khi serverless scale; đây là task cho tra từ/tạo ví dụ, không phải chấm đáp án.
- **Effort/phụ thuộc:** 1–2 ngày và quyết định hạ tầng theo traffic.
- **Nghiệm thu:** giới hạn có hiệu lực với nhiều instance, timeout/failure không giữ slot, không đổi semantics đăng nhập. Không tuyên bố in-memory limiter đồng bộ trên mọi instance.

## Các tối ưu hiện có cần giữ

- Shared pending GET, resource cache fresh 30 giây/stale tới 5 phút/giới hạn 24; generation chống response cũ sau mutation.
- Invalidation theo scope; logout/401 xóa account cache; không tự reload mọi thứ khi quay lại tab.
- POST answer trả session trực tiếp; không thêm GET sau POST và không tự retry write chưa rõ kết quả.
- Notebook 50 compact rows, search debounce 300 ms, chi tiết và Reading/editor lazy.
- Dashboard aggregate ở DB, review cursor theo nextReviewAt + entryId, index declarations và MongoClient reuse.
- Session store `touchAfter: 300`, static assets không đi qua session middleware, schema/index preparation tách khỏi cold start.
- Mascot WebP, immutable hashed chunks, reduced-motion; CSS cuối đã tắt ambient mascot loop, không coi các animation cũ còn trong file là đang chạy.
- Server giữ quyền chấm, authVersion, optimistic version, idempotent receipt và transaction. Mọi tối ưu phải giữ các contract này.

## Thứ tự triển khai đề xuất

1. **Vòng 1 — xử lý Kiểm tra chậm:** PERF-01 → xác minh 02/03 → PERF-04 → chỉ làm PERF-05 nếu còn bottleneck → PERF-06 đo nghiệm thu. Target là phản hồi đã commit, không chỉ thay spinner.
2. **Vòng 2 — tải trang và dữ liệu:** PERF-07/08/10 theo số đo; các task này có thể giao độc lập khi triển khai.
3. **Vòng 3 — tăng quy mô:** PERF-11–16 theo traffic/cardinality/cache-hit; bổ sung CI budget cho bundle và staging performance scenario.

Để đóng vòng 1 cần có actual answer trace, region của MongoDB, pool events và phép đo từ browser. Audit hiện hoàn tất ở mức source + build + read-only public probes; nguyên nhân chính của 2–3 giây và mức giảm sau sửa vẫn chưa được chứng minh.

## Triển khai đợt 1 — 04/12/2026

- PERF-01: thêm Server-Timing và structured timings cho connect/auth/từng DB operation/transaction; thêm User Timing local ở FE. Đã có phép đo, còn cần trace có đăng nhập trên bản deploy để đóng task.
- PERF-02/03: thêm duration của driver checkout/connection-ready khi gắn được async context; giữ cấu hình hiện tại đến khi có số đo từ Vercel và xác nhận DB region.
- PERF-04: answer chỉ đọc current item + item count + metadata; answer/action/finish ghi patch các trường thay đổi. Giữ transaction, receipt replay và version checks. Chưa mở rộng sang learn.
- PERF-05: chưa đổi số command/query plan, chờ baseline thực tế.
- PERF-06: thêm kiểm thử đúng/sai/không nhớ/retry/xung đột/pause/resume/next/finish và browser đo response/feedback. Mục tiêu p95 ≤1 giây chưa được xác nhận.
- PERF-09: bỏ khỏi phạm vi theo yêu cầu người dùng; giữ nguyên chờ auth ở trang giới thiệu.

Chi tiết field đo và cách đối chiếu: `docs/performance-improvements.md`, phần Review answer rollout. Thay đổi hiện ở working tree, chưa commit/push/deploy. Các phần audit phía trên là snapshot trước tối ưu.


## Cập nhật theo yêu cầu mới: chuyển thẳng task 04

Người dùng yêu cầu bỏ qua 01–03 ở lượt này. Giữ phần đo đã thêm trước đó,
không đổi region/pool và chưa triển khai task 05. Task 04 đã mở rộng sang learn,
review, skip, finish và đọc/khôi phục phiên: tối đa current + next item, count đầy
đủ, patch field thay đổi. Test replica set local kiểm chứng transaction thật,
concurrent duplicate requests, rollback, topic cursor và toàn bộ các bước phiên.
Mục tiêu production p95 ≤1 giây vẫn chưa được chứng minh; hoàn thành task 04
không đồng nghĩa mục tiêu đó đã đạt. Chưa commit/push/deploy.

## Kiểm chứng end-to-end local sau task 04

- Đã chạy 100 lượt trên browser + API + Mongo replica set thật, tài khoản synthetic, không mock API.
- Profile cố định: 390×844, CPU 4×, CDP latency 80 ms, down/up 5/1 Mbps; DB loopback; một user tuần tự, Node 24.11.1 trên host (khác engine Node 22.x production).
- p50 124,8 ms; p95 129,5 ms; max 369 ms; 100/100 lượt ≤1000 ms. API p95 42,36 ms. Mỗi lượt được kiểm tra receipt đã commit ngoài transaction sau response.
- Dữ liệu và 100 timing samples: `docs/performance/review-latency-local-2026-12-04.json`. Chạy lại bằng `npm run test:review-performance`.
- Chưa mở task 05 dựa vào số đo local này. Muốn quyết định cho Vercel cần trace bản deploy và đối chiếu stage timings; không suy ra production cũng đạt SLO.
- Vercel connector đã tìm thấy nhưng chưa cài/kết nối; chưa có quyền công cụ để kiểm chứng deploy. Goal p95 production vẫn còn mở.


## Production đã kiểm tra sau khi được authorize Vercel

Kết nối project đã hoạt động. Alias hiện tại trỏ deployment READY
`dpl_4N6wR79EkCNwLVtjd8YCCF54Lvef`, commit `b191870e5097aaaa51f30594b5c96a8608ce5af3`,
branch main, tạo 24/11/2026 lúc 20:18:47 (giờ Việt Nam). Chunk review thực tế
chưa có timing mới; health chưa có Server-Timing. Task 04 chưa nằm trong bản
production này. Không tiếp tục xem quyền kết nối là blocker; cần deploy working
tree đã kiểm thử rồi mới đo SLO trên bản đó.

Benchmark local đã chạy lại trên Node 22.23.5: p95 182,8 ms, max 375,8 ms,
100/100 dưới 1 giây; 92 tests và integration replica-set pass. Kết quả mới lưu
ở `docs/performance/review-latency-local-node22-2026-12-04.json`.


## Checkpoint cuối theo yêu cầu dừng và commit/push

Goal đã paused. Baseline production đủ 100 lượt sau task 04 tại iad1:
p50 2475,9 ms, p95 3709,3 ms, max 4057,8 ms; 0/100 dưới 1 giây. Dữ liệu
benchmark riêng đã dọn, không còn user/progress của fixture. File evidence:
`docs/performance/review-latency-production-iad1-2026-12-04.json`.

Sau khi user cho phép tối ưu region, MongoDB được xác minh ở AWS Singapore;
vercel.json đã thêm sin1. Deployment region `dpl_DiqEX8L66KoPQLsMwnP7BMrsNakp`
đã gửi trước yêu cầu dừng, trạng thái quan sát cuối BUILDING. Chưa xác minh
region phục vụ cuối cùng hay chạy lại 100 lượt sau đổi region. Mục tiêu p95
production ≤1 giây chưa đạt/chưa chứng minh; task 05 chưa làm, task 09 bị loại.
Các ghi chú trước đó là lịch sử theo từng bước; checkpoint này là trạng thái
để tiếp tục sau khi user yêu cầu resume.

## User resumed tasks 02 → 05 → 06 → 07

02: sin1 verified on production; same 100-entry dataset/profile p95 255.6 ms,
100/100 under 1 second. Raw production report is committed alongside the iad1
baseline (p95 3709.3 ms).

05: progress/preference reads combined; 7→6 operations plus commit. Real Mongo
integration confirms compound-index lookup/no collection scan, replay,
concurrent duplicates and rollback.

06: p50/p95 local regression budgets and real browser test for pending response,
≤100 ms pending acknowledgement and duplicate-submit prevention; runnable
command added, not an enforced GitHub required check.

07: removed repeat personal-entry fetch, delayed preference joins until relevant
filters/pages, preserved exact count/search contracts. Differential tests cover
100/1000/10000 entries and 13 query cases. Local first-page example 1223→761 ms;
remaining shared metadata/count work still scales with account size.


## Completed release 02 / 05 / 06 / 07

Final deployment dpl_A2fid8HLAzvY8s7z6RkYWWRu782c READY in sin1.
100/100 server-confirmed answers under one second; p50 174.5 ms, p95 267.9 ms,
max 576 ms, same fixture hash and mobile/CPU/network profile. Notebook smoke
verified pagination and due totals before/after review. Synthetic fixtures
removed. Task 05 reduced 7→6 operations plus commit; task 06 regression command
passed on Node 22; task 07 differential tests passed at 100/1000/10000 rows.
Task 09 remains excluded. Raw final evidence:
`docs/performance/review-latency-production-phase567-2026-12-04.json`.
See current-release section of performance-improvements.md for limitations and
historical checkpoints. No claim of physical-device/global traffic capacity or
forced cold-start performance is made.

## Release 08 / 10 / 11 implementation

- 08: compact summary and preview DTOs; collection-scoped indexed progress/position
  queries; full-entry endpoint preserved. Isolated Mongo tests cover owner
  isolation, ready-entry ordering, counts after writes and unrelated account data.
- 10: English-only Zod locale barrel in frontend builds; schemas unchanged,
  compiled validation parity checked. JS gzip total 236889→197798 bytes.
- 11: hashed JS/CSS entry assets, manifest-generated HTML and immutable hashed
  asset caching. Same-source/revised-CSS build checks pass. CSS route splitting
  remains deferred pending selector/cascade isolation; CSS bytes unchanged.
- 09: still excluded by the user's explicit correction.
- Measurements and limitations: `docs/performance-improvements.md`,
  `docs/performance/frontend-delivery-2026-12-04.json`.
- Production READY `dpl_4fYcBR5EZTVR5ps8JAPa8ZWR9jQY` at EnglishVocab,
  source `3749c60`, sin1 health confirmed. Three-collection API smoke and hashed
  asset cache headers pass; synthetic fixture cleaned. Raw evidence:
  `docs/performance/library-delivery-production-2026-12-04.json`.

## Release 12–16 implementation

12: one compact workspace bootstrap replaces three initializer requests, with
owner-scoped auth and write/reload invalidation. 13: transactional eligibility
metadata/indexes with resumable migration and legacy fallback. 14: indexed
counters without preference joins; levels still scan index keys. Production index
inventory/usage recorded; existing indexes retained. 15: versioned public catalogue
cache, per-owner snapshot counters, bounded encoding and backpressured account
export, preserving extension protocol 1 and 8 MB/20,000 guards. 16: shared Mongo
quota/job/cache/lease coordination, including successful-login refunds and TTL
expiry handling. No new Redis service or paid-provider test was used.

Local acceptance and limitations are detailed in `docs/performance-improvements.md`
and `docs/performance/scaling-local-2026-12-04.json`. Production rollout evidence
is recorded below after READY deployment, metadata migration and live smoke checks.


### Production acceptance — tasks 12–16

READY `dpl_J8GqjPx9ydn7ZdsKDLZXHGB97R7V` at EnglishVocab, sin1, source `088b209`.
Migration updated 68/68 rows; authoritative-field SHA-256 before/after matched.
Bootstrap initialization is 1 request; queue/grade/metadata checks passed. Snapshot
exports 4435 entries/6138028 bytes with owner-scoped monotonic versions; account
export returned the fixture's 20 rows. Synthetic fixtures were removed.

100-answer production regression: p50 175.1 ms, p95 258.6 ms, max 358.8 ms;
100/100 server-confirmed results ≤1 second under the same single-user profile and
dataset fingerprint as the prior production run. No forced platform cold start,
live multi-instance stress or paid provider call is claimed. Raw evidence:
`docs/performance/scaling-production-2026-12-04.json`,
`docs/performance/review-latency-production-phase1216-2026-12-04.json`.
