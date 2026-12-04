import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { chromium } from 'playwright';
import { initialProgress } from '../src/domain/scheduler.ts';

// Explicit production check; every database write is scoped to a generated owner.
assert.equal(process.env.LIBRARY_SMOKE_ALLOW_WRITES, '1');
assert.ok(process.env.MONGODB_URI);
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
const email = `library-smoke-${randomUUID()}@example.test`;
let owner,
  matchedDatabase = false;
const report = {
  origin,
  recordedAt: new Date().toISOString(),
  deploymentId: process.env.LIBRARY_SMOKE_DEPLOYMENT_ID ?? null,
  collections: [],
  fixtureCleaned: false,
};
await mkdir('.browser-check', { recursive: true });
try {
  const htmlResponse = await context.request.get(origin);
  assert.equal(htmlResponse.status(), 200);
  const html = await htmlResponse.text();
  report.htmlCacheControl = htmlResponse.headers()['cache-control'];
  assert.ok(!report.htmlCacheControl.includes('immutable'));
  const paths = [...html.matchAll(/(?:src|href)="([^\"]+\.(?:js|css))"/g)].map(
    (match) => match[1],
  );
  assert.equal(paths.length, 2);
  report.assets = [];
  for (const path of paths) {
    assert.match(path, /^\/assets\/app-[A-Z0-9]+\.(?:js|css)$/);
    const response = await context.request.get(origin + path);
    assert.equal(response.status(), 200);
    assert.match(response.headers()['cache-control'], /immutable/);
    report.assets.push({
      path,
      status: response.status(),
      cacheControl: response.headers()['cache-control'],
    });
  }
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.locator('.welcome-page').waitFor();
  assert.equal(
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('link[rel="stylesheet"]')).every(
        (link) => !!link.sheet,
      ),
    ),
    true,
  );
  await page.screenshot({
    path: '.browser-check/perf81011-production-mobile.png',
    fullPage: true,
  });
  const register = await context.request.post(origin + '/api/auth/register', {
    data: { name: 'Library Smoke', email, password: randomUUID() },
    headers: { Origin: origin },
  });
  assert.equal(register.status(), 201);
  owner = (await register.json()).user.id;
  await client.connect();
  assert.ok(
    await db.collection('users').findOne({ _id: owner, email }),
    'Database does not match production fixture',
  );
  matchedDatabase = true;
  for (const collection of ['ielts', 'daily', 'idioms']) {
    await db.collection('user_progress').deleteMany({ userId: owner });
    const summaries = await context.request.get(
      origin + '/api/library/topic-summaries?collection=' + collection,
    );
    assert.equal(summaries.status(), 200);
    assert.equal(summaries.headers()['cache-control'], 'private, no-store');
    const topics = (await summaries.json()).topics;
    assert.ok(topics.length > 0);
    assert.ok(
      topics.every(
        (topic) =>
          !('entryIds' in topic) &&
          topic.learned === 0 &&
          topic.processed === 0,
      ),
    );
    const topic = topics.find((t) => t.total > 0);
    assert.ok(topic);
    const previewResponse = await context.request.get(
      origin + '/api/library/topics/' + topic.id + '/preview',
    );
    assert.equal(previewResponse.status(), 200);
    const preview = (await previewResponse.json()).entries;
    const fullResponse = await context.request.get(
      origin + '/api/library/topics/' + topic.id + '/entries',
    );
    assert.equal(fullResponse.status(), 200);
    const full = (await fullResponse.json()).entries;
    assert.deepEqual(
      preview,
      full.map(({ id, headword, partOfSpeech, meaningVi }) => ({
        id,
        headword,
        partOfSpeech,
        meaningVi,
      })),
    );
    assert.ok(preview.length > 0);
    await db
      .collection('user_progress')
      .insertOne({
        ...initialProgress(preview[0].id, Date.now()),
        userId: owner,
      });
    const updatedResponse = await context.request.get(
      origin + '/api/library/topic-summaries?collection=' + collection,
    );
    const updated = (await updatedResponse.json()).topics.find(
      (t) => t.id === topic.id,
    );
    assert.equal(updated.learned, 1);
    assert.equal(updated.processed, 1);
    report.collections.push({
      collection,
      topicCount: topics.length,
      previewCount: preview.length,
      previewBytes: Buffer.byteLength(JSON.stringify({ entries: preview })),
      fullBytes: Buffer.byteLength(JSON.stringify({ entries: full })),
      learnedAfterWrite: updated.learned,
    });
  }
} finally {
  try {
    if (owner && matchedDatabase) {
      await db.collection('user_progress').deleteMany({ userId: owner });
      const cookie = (await context.cookies()).find(
        (c) => c.name === 'englishvocab.sid',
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
      await db.collection('user_settings').deleteOne({ _id: owner });
      await db.collection('users').deleteOne({ _id: owner, email });
      assert.equal(
        await db.collection('users').countDocuments({ _id: owner }),
        0,
      );
      assert.equal(
        await db.collection('user_progress').countDocuments({ userId: owner }),
        0,
      );
      report.fixtureCleaned = true;
    }
    await writeFile(
      '.browser-check/library-production-smoke.json',
      JSON.stringify(report, null, 2) + '\n',
    );
  } finally {
    await browser.close();
    await client.close();
  }
}
console.log(JSON.stringify(report));
