import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { chromium } from 'playwright';
import { initialProgress } from '../src/domain/scheduler.ts';
import { snapshotSchema } from '../src/shared/schemas/snapshot.ts';

// Explicit invocation; all writes/cleanup use the generated fixture owner.
assert.equal(process.env.SCALING_SMOKE_ALLOW_WRITES, '1');
const origin = 'https://englishvocab-ten.vercel.app';
const client = new MongoClient(process.env.MONGODB_URI, {
  serverSelectionTimeoutMS: 8000,
});
const db = client.db(process.env.MONGODB_DB || 'englishvocab');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  reducedMotion: 'reduce',
});
const email = `scaling-${randomUUID()}@example.test`,
  password = randomUUID();
const report = {
  origin,
  recordedAt: new Date().toISOString(),
  deploymentId: process.env.SCALING_SMOKE_DEPLOYMENT_ID,
  fixtureCleaned: false,
};
let owner,
  matchedDatabase = false;
await mkdir('.browser-check', { recursive: true });
const headers = { Origin: origin };
const get = async (path) => {
  const response = await context.request.get(origin + path);
  assert.equal(response.status(), 200, `${path}: ${response.status()}`);
  return response.json();
};
const post = async (path, data) => {
  const response = await context.request.post(origin + path, { headers, data });
  assert.ok(
    [200, 201].includes(response.status()),
    `${path}: ${response.status()}`,
  );
  return response.json();
};
try {
  owner = (
    await post('/api/auth/register', { email, password, name: 'Scaling Smoke' })
  ).user.id;
  await client.connect();
  assert.ok(await db.collection('users').findOne({ _id: owner, email }));
  matchedDatabase = true;
  const page = await context.newPage(),
    counts = {};
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) counts[path] = (counts[path] || 0) + 1;
  });
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Chào Scaling Smoke!' }).waitFor();
  assert.equal(counts['/api/workspace/bootstrap'], 1);
  for (const path of [
    '/api/study/learn/active',
    '/api/study/review/active',
    '/api/settings',
  ])
    assert.equal(counts[path] || 0, 0);
  report.startupRequests = counts;
  await page.screenshot({
    path: '.browser-check/scaling-production-mobile.png',
    fullPage: true,
  });
  const entries = [];
  for (const collectionId of ['ielts', 'daily'])
    entries.push(
      ...(await db
        .collection('shared_entries')
        .find({ collectionId, contentStatus: 'ready' })
        .sort({ _id: 1 })
        .limit(10)
        .toArray()),
    );
  assert.equal(entries.length, 20);
  const learnedAt = Date.now() - 3 * 3600000;
  await db.collection('user_progress').insertMany(
    entries.map((entry) => ({
      ...initialProgress(entry.id, learnedAt),
      userId: owner,
      queueSchema: 1,
      collectionId: entry.collectionId,
      queueReady: true,
      reviewEnabled: true,
    })),
  );
  const summary = (await get('/api/progress/summary')).summary;
  assert.equal(summary.learnedCount, 20);
  assert.equal(summary.dueCount, 20);
  const toggle = await context.request.patch(
    origin + '/api/progress/' + entries[0].id + '/review-preference',
    { headers, data: { reviewEnabled: false } },
  );
  assert.equal(toggle.status(), 200);
  assert.equal(
    (
      await db
        .collection('user_progress')
        .findOne({ userId: owner, entryId: entries[0].id })
    ).reviewEnabled,
    false,
  );
  assert.equal((await get('/api/progress/summary')).summary.dueCount, 19);
  const review = (
    await post('/api/study/review', { collection: 'ielts', limit: 10 })
  ).session;
  assert.equal(review.total, 9);
  const bootstrap = await get('/api/workspace/bootstrap');
  assert.equal(bootstrap.review.id, review.id);
  assert.deepEqual(Object.keys(bootstrap.review).sort(), [
    'id',
    'index',
    'phase',
    'total',
  ]);
  const raw = await db
    .collection('study_sessions')
    .findOne({ _id: review.id, userId: owner });
  const answer = await post('/api/study/review/' + review.id + '/answer', {
    version: review.version,
    attemptId: review.question.attemptId,
    answer: raw.items[0].example.targetSurface,
    forgotten: false,
  });
  assert.equal(answer.event.correct, true);
  assert.ok(
    await db
      .collection('study_receipts')
      .findOne({ userId: owner, _id: review.question.attemptId }),
  );
  const progress = await db
    .collection('user_progress')
    .findOne({ userId: owner, entryId: raw.items[0].entry.id });
  assert.equal(progress.queueSchema, 1);
  assert.equal(progress.reviewEnabled, true);
  await post('/api/study/review/' + review.id + '/action', {
    version: answer.session.version,
    action: 'finish',
    answer: '',
  });
  assert.equal((await get('/api/workspace/bootstrap')).review, null);
  report.review = {
    seeded: 20,
    dueAfterDisable: 19,
    ieltsSelected: 9,
    answerServerConfirmed: true,
    metadataPreserved: true,
  };
  const globalBefore = (
    await db.collection('snapshot_counters').findOne({ _id: 'extension' })
  ).version;
  const start = performance.now();
  const first = await post('/api/transfers/snapshot', {});
  const coldMs = performance.now() - start;
  snapshotSchema.parse(first.snapshot);
  assert.equal(first.ownerId, owner);
  const warm = performance.now();
  const second = await post('/api/transfers/snapshot', {});
  const warmMs = performance.now() - warm;
  assert.ok(second.snapshot.version > first.snapshot.version);
  assert.equal(
    (await db.collection('snapshot_counters').findOne({ _id: 'extension' }))
      .version,
    globalBefore,
  );
  assert.equal(
    Buffer.byteLength(JSON.stringify(first.snapshot)),
    first.summary.bytes,
  );
  report.snapshot = {
    ...first.summary,
    firstMs: coldMs,
    secondMs: warmMs,
    versionMonotonic: true,
    globalCounterUnchanged: true,
  };
  const exported = await get('/api/notebook/export');
  assert.equal(exported.format, 'englishvocab-account-export');
  assert.equal(exported.rows.length, 20);
  assert.ok(
    exported.rows.every(
      (row) => !row.progress || !('queueSchema' in row.progress),
    ),
  );
  report.accountExport = {
    rows: exported.rows.length,
    format: exported.format,
    internalMetadataExcluded: true,
  };
  const health = await context.request.get(origin + '/api/health');
  assert.equal(health.status(), 200);
  assert.match(health.headers()['x-vercel-id'], /::sin1::/);
  report.functionRegion = 'sin1';
  report.externalProvider =
    'Not invoked; shared quotas/concurrency validated with mocked provider in integration tests.';
} finally {
  try {
    if (owner && matchedDatabase) {
      for (const collection of [
        'user_progress',
        'study_receipts',
        'study_sessions',
        'review_preferences',
        'topic_learning',
      ])
        await db.collection(collection).deleteMany({ userId: owner });
      await db
        .collection('snapshot_counters')
        .deleteOne({ _id: `extension:${owner}` });
      await db.collection('user_settings').deleteOne({ _id: owner });
      const cookie = (await context.cookies()).find(
        (cookie) => cookie.name === 'englishvocab.sid',
      );
      if (cookie) {
        const signed = decodeURIComponent(cookie.value),
          id = signed.startsWith('s:')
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
      assert.equal(
        await db.collection('user_progress').countDocuments({ userId: owner }),
        0,
      );
      assert.equal(
        await db.collection('users').countDocuments({ _id: owner }),
        0,
      );
      report.fixtureCleaned = true;
    }
    await mkdir('.browser-check', { recursive: true });
    await writeFile(
      '.browser-check/scaling-production-smoke.json',
      JSON.stringify(report, null, 2) + '\n',
    );
  } finally {
    await browser.close();
    await client.close();
  }
}
console.log(JSON.stringify(report));
