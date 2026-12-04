import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { startLocalMongo } from '../helpers/localMongo';
import { sample } from '../fixtures';
import { initialProgress } from '../../src/domain/scheduler';

// Real FE/API/auth/transactions; no intercepted application requests or production DB.
test(
  'review click-to-confirmed-feedback benchmark with an isolated real database',
  { timeout: 180000 },
  async (t) => {
    const local = await startLocalMongo(t);
    const handler: { current?: RequestListener } = {};
    const server = createServer((req, res) =>
      handler.current ? handler.current(req, res) : res.writeHead(503).end(),
    );
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    t.after(() => new Promise<void>((ok) => server.close(() => ok())));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    process.env.MONGODB_URI = local.uri;
    process.env.MONGODB_DB = 'review_benchmark';
    process.env.SESSION_SECRET = 'local-review-benchmark-secret-32-characters';
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';
    const { connectMongo, client } =
      await import('../../server/src/database/mongo');
    await connectMongo();
    t.after(() => client.close());
    const { prepareDatabase } =
      await import('../../server/src/database/prepare');
    await prepareDatabase();
    const { users } = await import('../../server/src/modules/auth/users');
    const { hashPassword } =
      await import('../../server/src/modules/auth/password');
    const { sharedEntries } =
      await import('../../server/src/modules/library/collections');
    const { userProgress } =
      await import('../../server/src/modules/progress/collections');
    const { studyReceipts } =
      await import('../../server/src/modules/study/collections');
    const password = randomUUID();
    const owner = randomUUID();
    await users.insertOne({
      _id: owner,
      email: 'benchmark@example.test',
      name: 'Benchmark',
      passwordHash: await hashPassword(password),
      role: 'learner',
      active: true,
      createdAt: new Date(),
    });
    const entries = Array.from({ length: 100 }, (_, index) => ({
      ...sample(),
      id: `benchmark-${index.toString().padStart(3, '0')}`,
    }));
    await sharedEntries.insertMany(
      entries.map((entry) => ({ ...entry, _id: entry.id })),
    );
    await userProgress.insertMany(
      entries.map((entry) => ({
        ...initialProgress(entry.id, 0),
        userId: owner,
        queueSchema: 1, reviewEnabled: true, queueReady: true, collectionId: entry.collectionId,
      })),
    );
    const apiMetrics: {
      route: string;
      durationMs: number;
      timing?: {
        stages: Record<string, number>;
        counts: Record<string, number>;
      };
    }[] = [];
    t.mock.method(console, 'log', (line: unknown) => {
      if (typeof line !== 'string' || !line.startsWith('{')) return;
      const metric = JSON.parse(line);
      if (metric.event === 'api_request') apiMetrics.push(metric);
    });
    const { createApp } = await import('../../server/src/app');
    handler.current = createApp();
    const browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
      headless: true,
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const login = await context.request.post(origin + '/api/auth/login', {
      data: { email: 'benchmark@example.test', password },
      headers: { Origin: origin },
    });
    assert.equal(login.status(), 200);
    const created = await context.request.post(origin + '/api/study/review', {
      data: { limit: 100 },
      headers: { Origin: origin },
    });
    assert.equal(created.status(), 201);
    const session = (await created.json()).session;
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin);
    await page
      .getByRole('button', { name: 'Tiếp tục ôn', exact: true })
      .click();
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
    // Capture at DOM commit + next frame. This is a render timing proxy, not pixels.
    await page.evaluate(() => {
      const target = window as typeof window & {
        reviewSamples?: { elapsedMs: number; responseMs: number }[];
      };
      target.reviewSamples = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'review-answer-feedback')
            target.reviewSamples!.push({
              elapsedMs: entry.duration,
              responseMs:
                performance.getEntriesByName('review-answer-response').at(-1)
                  ?.duration ?? -1,
            });
        }
      });
      observer.observe({ type: 'measure' });
    });
    for (let index = 0; index < 100; index++) {
      const inputs = page.locator('.cloze-cell input');
      for (let letter = 0; letter < 5; letter++)
        await inputs.nth(letter).fill('hobby'[letter]!);
      const response = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' && res.url().endsWith('/answer'),
      );
      await page.getByRole('button', { name: 'Kiểm tra', exact: true }).click();
      const answered = await response;
      assert.equal(answered.status(), 200);
      const body = await answered.json();
      assert.equal(body.kind, 'committed');
      assert.equal(body.session.phase, 'feedback');
      // Confirm the receipt is visible outside the transaction before counting feedback.
      assert.ok(
        await studyReceipts.findOne({ _id: body.event.id, userId: owner }),
      );
      await page.getByText('Đúng rồi!', { exact: true }).waitFor();
      await page.waitForFunction(
        (count) =>
          ((window as typeof window & { reviewSamples?: unknown[] })
            .reviewSamples?.length ?? 0) >= count,
        index + 1,
      );
      await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
      if (index < 99) await page.locator('.cloze-cell input').first().waitFor();
    }
    const samples = await page.evaluate(
      () =>
        (
          window as typeof window & {
            reviewSamples: { elapsedMs: number; responseMs: number }[];
          }
        ).reviewSamples,
    );
    const percentile = (values: number[], q: number) =>
      [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1]!;
    const answers = apiMetrics.filter((metric) =>
      metric.route.endsWith('/answer'),
    );
    assert.equal(samples.length, 100);
    assert.equal(answers.length, 100);
    assert.equal(
      await studyReceipts.countDocuments({
        userId: owner,
        sessionId: session.id,
      }),
      100,
    );
    assert.deepEqual(errors, []);
    const report = {
      recordedAt: new Date().toISOString(),
      environment:
        'local-only, isolated real MongoDB replica set + Express + production FE',
      nodeVersion: process.version,
      profile: {
        viewport: '390x844',
        cpuSlowdown: 4,
        browserNetworkLatencyMs: 80,
        downloadMbps: 5,
        uploadMbps: 1,
        dbNetwork: 'loopback',
        concurrency: 1,
        dataset:
          '100 synthetic entries, one authenticated account, correct answers',
        warmup:
          'login/session creation/page load excluded; all 100 answers included',
        coldStart: 'not a Vercel cold-start measurement',
        timing:
          'submit action to next animation frame after feedback DOM commit',
        sessionTouchAfterSeconds: 300,
      },
      count: samples.length,
      firstAnswerMs: samples[0]!.elapsedMs,
      p50Ms: percentile(
        samples.map((s) => s.elapsedMs),
        0.5,
      ),
      p95Ms: percentile(
        samples.map((s) => s.elapsedMs),
        0.95,
      ),
      maxMs: Math.max(...samples.map((s) => s.elapsedMs)),
      within1000ms: samples.filter((s) => s.elapsedMs <= 1000).length,
      responseP95Ms: percentile(
        samples.map((s) => s.responseMs),
        0.95,
      ),
      serverP95Ms: percentile(
        answers.map((m) => m.durationMs),
        0.95,
      ),
      stageP95Ms: Object.fromEntries(
        [
          'auth_session',
          'auth_user',
          'review_transaction',
          'review_attempt',
          'db_checkout',
        ].map((stage) => [
          stage,
          percentile(
            answers.map((m) => m.timing?.stages[stage] ?? 0),
            0.95,
          ),
        ]),
      ),
      productionVerified: false,
      samples,
    };
    await mkdir('.browser-check', { recursive: true });
    await writeFile(
      '.browser-check/review-latency-local.json',
      JSON.stringify(report, null, 2),
    );
    t.diagnostic(JSON.stringify({ ...report, samples: undefined }));
    assert.ok(
      report.p50Ms <= 500,
      `Local profile p50 ${report.p50Ms}ms exceeds budget`,
    );
    assert.ok(
      report.p95Ms <= 1000,
      `Local profile p95 ${report.p95Ms}ms exceeds budget`,
    );
  },
);
