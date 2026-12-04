import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { chromium } from 'playwright';
import { initialProgress } from '../src/domain/scheduler.ts';
import { normalizeAnswer } from '../src/domain/grading.ts';

// Explicit invocation only. Creates/removes its own synthetic account and progress.
const origin = 'https://englishvocab-ten.vercel.app';
assert.equal(
  process.env.REVIEW_BENCH_ALLOW_WRITES,
  '1',
  'Set REVIEW_BENCH_ALLOW_WRITES=1 for the dedicated production fixture',
);
assert.ok(process.env.MONGODB_URI, 'Configured database connection required');
const client = new MongoClient(process.env.MONGODB_URI, {
  serverSelectionTimeoutMS: 8000,
});
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
});
const db = client.db(process.env.MONGODB_DB || 'englishvocab');
let owner;
let matchedDatabase = false;
const samples = [];
const email = `performance-${randomUUID()}@example.test`;
const password = randomUUID();
await mkdir('.browser-check', { recursive: true });
const savePrivate = async () =>
  writeFile(
    '.browser-check/production-review-fixture-private.json',
    JSON.stringify({
      owner,
      email,
      password,
      cookies: await context.cookies(),
      origin,
    }),
    { mode: 0o600 },
  );
function summary(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: values.length,
    p50Ms: sorted[Math.ceil(values.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(values.length * 0.95) - 1],
    maxMs: sorted.at(-1),
    within1000ms: values.filter((ms) => ms <= 1000).length,
  };
}
try {
  const register = await context.request.post(origin + '/api/auth/register', {
    data: { name: 'Performance Benchmark', email, password },
    headers: { Origin: origin },
  });
  assert.equal(
    register.status(),
    201,
    `Fixture registration HTTP ${register.status()}`,
  );
  owner = (await register.json()).user.id;
  await savePrivate();
  await client.connect();
  assert.ok(
    await db.collection('users').findOne({ _id: owner, email }),
    'Configured DB does not match the production account; no fixture progress written',
  );
  matchedDatabase = true;
  const candidates = await db
    .collection('shared_entries')
    .find({
      contentStatus: 'ready',
      collectionId: { $in: ['ielts', 'daily', 'idioms'] },
    })
    .sort({ _id: 1 })
    .limit(1000)
    .toArray();
  const entries = candidates
    .filter((entry) =>
      entry.examples[0]?.acceptedAnswers.some(
        (answer) =>
          normalizeAnswer(answer) ===
          normalizeAnswer(entry.examples[0].targetSurface),
      ),
    )
    .slice(0, 100)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  assert.equal(entries.length, 100, 'Need 100 ready fixture candidates');
  const datasetSha256 = createHash('sha256')
    .update(
      JSON.stringify(
        entries.map((entry) => [
          entry.id,
          entry.revision,
          entry.examples[0].targetSurface,
        ]),
      ),
    )
    .digest('hex');
  if (process.env.REVIEW_BENCH_EXPECT_DATASET_SHA256)
    assert.equal(
      datasetSha256,
      process.env.REVIEW_BENCH_EXPECT_DATASET_SHA256,
      'Dataset differs from baseline',
    );

  const learnedAt = Date.now() - 3 * 3600000;
  await db.collection('user_progress').insertMany(
    entries.map((entry) => ({
      ...initialProgress(entry.id, learnedAt),
      userId: owner,
      queueSchema: 1,
      reviewEnabled: true,
      queueReady: true,
      collectionId: entry.collectionId,
    })),
  );
  if (process.env.REVIEW_BENCH_VERIFY_NOTEBOOK === '1') {
    const page = await context.request.get(
      origin + '/api/notebook/list?scope=learned&page=1',
    );
    assert.equal(page.status(), 200);
    const notebook = await page.json();
    assert.equal(notebook.total, 100);
    assert.equal(notebook.rows.length, 50);
    const due = await context.request.get(
      origin + '/api/notebook/list?scope=learned&dueOnly=true',
    );
    assert.equal((await due.json()).total, 100);
  }
  const created = await context.request.post(origin + '/api/study/review', {
    data: { limit: 100 },
    headers: { Origin: origin },
  });
  assert.equal(
    created.status(),
    201,
    `Review creation HTTP ${created.status()}`,
  );
  const session = (await created.json()).session;
  assert.equal(session.total, 100);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(origin);
  await page.getByRole('button', { name: 'Tiếp tục ôn', exact: true }).click();
  await page.locator('.cloze-cell input').first().waitFor();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 80,
    downloadThroughput: 5_000_000 / 8,
    uploadThroughput: 1_000_000 / 8,
  });
  await page.evaluate(() => {
    window.reviewBenchmarkSamples = [];
    const observer = new PerformanceObserver((list) => {
      for (const item of list.getEntries())
        if (item.name === 'review-answer-feedback')
          window.reviewBenchmarkSamples.push({
            feedbackMs: item.duration,
            responseMs: performance
              .getEntriesByName('review-answer-response')
              .at(-1)?.duration,
          });
    });
    observer.observe({ type: 'measure' });
  });
  for (let index = 0; index < entries.length; index++) {
    const idle = index >= 90;
    if (idle) await new Promise((ok) => setTimeout(ok, 6000));
    const letters = Array.from(
      entries[index].examples[0].targetSurface.normalize('NFKC'),
    ).filter((letter) => /\p{L}/u.test(letter));
    const inputs = page.locator('.cloze-cell input');
    assert.equal(await inputs.count(), letters.length);
    for (let letter = 0; letter < letters.length; letter++)
      await inputs.nth(letter).fill(letters[letter]);
    const result = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/answer'),
    );
    await page.getByRole('button', { name: 'Kiểm tra', exact: true }).click();
    const response = await result;
    assert.equal(
      response.status(),
      200,
      `Answer ${index + 1} HTTP ${response.status()}`,
    );
    if (process.env.REVIEW_BENCH_EXPECT_REGION)
      assert.ok(
        response
          .headers()
          ['x-vercel-id']?.includes(
            `::${process.env.REVIEW_BENCH_EXPECT_REGION}::`,
          ),
        'Unexpected serving function region',
      );
    const body = await response.json();
    assert.equal(body.kind, 'committed');
    assert.equal(body.event.correct, true);
    assert.equal(body.session.feedback.entry.id, entries[index].id);
    assert.ok(
      await db
        .collection('study_receipts')
        .findOne({ _id: body.event.id, userId: owner }),
      'Receipt not visible after response',
    );
    await page.getByText('Đúng rồi!', { exact: true }).waitFor();
    await page.waitForFunction(
      (count) => window.reviewBenchmarkSamples.length >= count,
      index + 1,
    );
    const timing = await page.evaluate(() =>
      window.reviewBenchmarkSamples.at(-1),
    );
    samples.push({
      index: index + 1,
      group: index === 0 ? 'first-answer' : idle ? 'idle-6s' : 'steady',
      ...timing,
      vercelId: response.headers()['x-vercel-id'] ?? null,
      serverTiming: response.headers()['server-timing'] ?? null,
      requestId: response.headers()['x-request-id'] ?? null,
    });
    await writeFile(
      '.browser-check/review-latency-production-progress.json',
      JSON.stringify({ origin, samples }, null, 2),
    );
    if ((index + 1) % 10 === 0)
      console.log(
        JSON.stringify({
          completed: index + 1,
          latestFeedbackMs: timing.feedbackMs,
        }),
      );
    await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    if (index < 99) await page.locator('.cloze-cell input').first().waitFor();
  }
  assert.equal(
    await db
      .collection('study_receipts')
      .countDocuments({ userId: owner, sessionId: session.id }),
    100,
  );
  if (process.env.REVIEW_BENCH_VERIFY_NOTEBOOK === '1') {
    const due = await context.request.get(
      origin + '/api/notebook/list?scope=learned&dueOnly=true',
    );
    assert.equal(due.status(), 200);
    assert.equal((await due.json()).total, 0);
  }
  const report = {
    recordedAt: new Date().toISOString(),
    origin,
    deploymentId: process.env.REVIEW_BENCH_DEPLOYMENT_ID ?? null,
    expectedFunctionRegion: process.env.REVIEW_BENCH_EXPECT_REGION ?? null,
    datasetSha256,
    nodeVersion: process.version,
    browserVersion: browser.version(),
    profile: {
      viewport: '390x844',
      cpuSlowdown: 4,
      extraBrowserLatencyMs: 80,
      downloadMbps: 5,
      uploadMbps: 1,
      concurrency: 1,
      dataset:
        '100 existing ready library entries; synthetic account and due progress; correct answers',
      groups: 'first answer + 89 steady + 10 with >=6s idle before typing',
      coldStart:
        'Not forced; first-answer group is not proof of platform cold start',
      timing:
        'submit to frame callback after feedback DOM commit; receipt verified outside transaction',
    },
    ...summary(samples.map((sample) => sample.feedbackMs)),
    groups: Object.fromEntries(
      ['first-answer', 'steady', 'idle-6s'].map((group) => [
        group,
        summary(
          samples
            .filter((sample) => sample.group === group)
            .map((sample) => sample.feedbackMs),
        ),
      ]),
    ),
    samples,
  };
  await writeFile(
    '.browser-check/review-latency-production.json',
    JSON.stringify(report, null, 2),
  );
  console.log(
    JSON.stringify({
      result: 'measured',
      ...summary(samples.map((sample) => sample.feedbackMs)),
      targetMet: report.p95Ms <= 1000,
    }),
  );
} finally {
  // Every cleanup predicate is restricted to this generated fixture owner.
  if (owner && matchedDatabase) {
    for (const collection of [
      'user_progress',
      'study_receipts',
      'study_sessions',
      'review_preferences',
      'topic_learning',
    ])
      await db.collection(collection).deleteMany({ userId: owner });
    await db.collection('user_settings').deleteOne({ _id: owner });
    const sid = (await context.cookies()).find(
      (cookie) => cookie.name === 'englishvocab.sid',
    );
    if (sid) {
      const signed = decodeURIComponent(sid.value);
      const id = signed.startsWith('s:')
        ? signed.slice(2, signed.lastIndexOf('.'))
        : null;
      if (id) {
        const stored = await db
          .collection('auth_sessions')
          .findOne({ _id: id });
        if (stored && JSON.parse(stored.session).userId === owner)
          await db.collection('auth_sessions').deleteOne({ _id: id });
      }
    }
    await db.collection('users').deleteOne({ _id: owner, email });
    console.log(JSON.stringify({ syntheticFixtureCleaned: true }));
  }
  await browser.close();
  await client.close();
}
