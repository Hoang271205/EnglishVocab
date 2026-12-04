import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { mkdir, writeFile } from 'node:fs/promises';
import { startLocalMongo } from '../helpers/localMongo';

test(
  '16: independent middleware instances share quota, jobs, cache and expiring capacity',
  { timeout: 90000 },
  async (t) => {
    const local = await startLocalMongo(t);
    Object.assign(process.env, {
      MONGODB_URI: local.uri,
      MONGODB_DB: 'shared_limits',
      SESSION_SECRET: 'limits-test-secret-at-least-32-characters',
      APP_ORIGIN: 'http://localhost:3001',
      NODE_ENV: 'test',
    });
    const { db, client, connectMongo } =
      await import('../../server/src/database/mongo');
    await connectMongo();
    t.after(() => client.close());
    const {
      ensureQuotaIndexes,
      consumeQuota,
      refundQuota,
      sharedRateLimit,
      requestQuotas,
    } = await import('../../server/src/services/shared-rate-limit');
    const {
      ensureExampleIndexes,
      acquireProviderSlot,
      releaseProviderSlot,
      sharedExample,
      exampleCacheKey,
    } = await import('../../server/src/modules/dictionary/shared-examples');
    await ensureQuotaIndexes();
    await ensureExampleIndexes();
    const quotaNow = Date.now();
    const tickets = await Promise.all(
      Array.from({ length: 40 }, () =>
        consumeQuota('atomic', 'user', 60000, quotaNow),
      ),
    );
    assert.deepEqual(
      tickets.map((ticket) => ticket.totalHits).sort((a, b) => a - b),
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    const next = await consumeQuota('atomic', 'user', 60000, quotaNow + 60001);
    await refundQuota(tickets[0]!.id, tickets[0]!.resetTime);
    assert.equal((await requestQuotas.findOne({ _id: next.id }))?.hits, 1);
    const origins: string[] = [];
    for (let i = 0; i < 2; i++) {
      const app = express();
      app.get(
        '/login',
        sharedRateLimit({
          namespace: 'login-test',
          windowMs: 60000,
          limit: 3,
          skipSuccessfulRequests: true,
          keyGenerator: () => 'same-user',
          message: { error: 'limited' },
        }),
        (req, res) => {
          res.status(req.query.fail ? 401 : 200).json({});
        },
      );
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((ok) => server.once('listening', ok));
      t.after(
        () =>
          new Promise<void>((ok) => {
            server.closeAllConnections();
            server.close(() => ok());
          }),
      );
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      origins.push(`http://127.0.0.1:${address.port}`);
    }
    for (let i = 0; i < 5; i++) {
      assert.equal((await fetch(origins[i % 2] + '/login')).status, 200);
    }
    for (let i = 0; i < 3; i++) {
      assert.equal((await fetch(origins[i % 2] + '/login?fail=1')).status, 401);
    }
    assert.equal((await fetch(origins[1] + '/login?fail=1')).status, 429);
    const tokens = Array.from({ length: 32 }, (_, i) => `token-${i}`),
      now = Date.now();
    const slots = await Promise.all(
      tokens.map((token) => acquireProviderSlot(token, now)),
    );
    assert.equal(slots.filter(Boolean).length, 16);
    await releaseProviderSlot(tokens[slots.findIndex(Boolean)]!);
    assert.equal(await acquireProviderSlot('replacement', now), true);
    assert.equal(
      await acquireProviderSlot('expired-replacement', now + 31000),
      true,
    );
    await db.collection('provider_capacity').deleteMany({});
    const input = {
      word: 'draft',
      partOfSpeech: 'noun',
      definition: 'A current of air.',
      forms: ['drafts'],
    };
    let calls = 0;
    const generate = async () => {
      calls++;
      await new Promise((ok) => setTimeout(ok, 80));
      return 'A cold draft blew through the room.';
    };
    const results = await Promise.all([
      sharedExample(input, 'model-a', generate),
      sharedExample(input, 'model-a', generate),
    ]);
    assert.equal(calls, 1);
    assert.equal(results[0], results[1]);
    await sharedExample(input, 'model-a', generate);
    assert.equal(calls, 1);
    await sharedExample(input, 'model-b', generate);
    assert.equal(calls, 2);
    assert.notEqual(
      exampleCacheKey(input, 'model-a'),
      exampleCacheKey(input, 'model-b'),
    );
    await db
      .collection<{ _id: string; expiresAt: Date }>('example_cache')
      .updateOne(
        { _id: exampleCacheKey(input, 'model-a') },
        { $set: { expiresAt: new Date(0) } },
      );
    await sharedExample(input, 'model-a', generate);
    assert.equal(calls, 3);
    await assert.rejects(
      sharedExample(input, 'failure', async () => {
        throw new Error('timeout');
      }),
      /timeout/,
    );
    assert.equal(
      await db
        .collection<{ _id: string }>('example_jobs')
        .countDocuments({ _id: exampleCacheKey(input, 'failure') }),
      0,
    );
    assert.equal(
      (
        await db
          .collection<{ _id: string; leases: unknown[] }>('provider_capacity')
          .findOne({ _id: 'examples' })
      )?.leases.length,
      0,
    );
    let nullCalls = 0;
    await Promise.all([
      sharedExample(input, 'null', async () => {
        nullCalls++;
        return null;
      }),
      sharedExample(input, 'null', async () => {
        nullCalls++;
        return null;
      }),
    ]);
    assert.equal(nullCalls, 1);
    await mkdir('.browser-check', { recursive: true });
    const report = {
      atomicConcurrentRequests: 40,
      middlewareInstances: 2,
      sharedFailedLoginLimit: 3,
      successfulLoginsRefunded: true,
      globalCapacity: 16,
      contendingRequests: 32,
      sameKeyProviderCalls: 1,
      modelKeyIsolation: true,
      expiryVerified: true,
      errorReleasesLease: true,
      staleLeaseReclaimed: true,
      ttlIndexes: (
        await db
          .collection<{ _id: string; expiresAt: Date }>('example_cache')
          .indexes()
      ).map((index) => ({
        name: index.name,
        expireAfterSeconds: index.expireAfterSeconds,
      })),
    };
    await writeFile(
      '.browser-check/shared-limits.json',
      JSON.stringify(report, null, 2),
    );
    t.diagnostic(JSON.stringify(report));
  },
);
