import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import type { Request } from 'express';
import { mkdir, writeFile } from 'node:fs/promises';
import { startLocalMongo } from '../helpers/localMongo';
import { initialProgress } from '../../src/domain/scheduler';
import { sample } from '../fixtures';

test(
  '12–14: bootstrap, indexed queue and dashboard preserve owner/time/write semantics',
  { timeout: 180000 },
  async (t) => {
    const local = await startLocalMongo(t);
    Object.assign(process.env, {
      MONGODB_URI: local.uri,
      MONGODB_DB: 'scaling_read_model',
      SESSION_SECRET: 'scaling-test-secret-at-least-32-characters',
      APP_ORIGIN: 'http://localhost:3001',
      NODE_ENV: 'test',
    });
    const { client, connectMongo } =
      await import('../../server/src/database/mongo');
    await connectMongo();
    t.after(() => client.close());
    const { prepareDatabase } =
      await import('../../server/src/database/prepare');
    await prepareDatabase();
    const { userProgress, reviewPreferences } =
      await import('../../server/src/modules/progress/collections');
    const { sharedEntries } =
      await import('../../server/src/modules/library/collections');
    const { personalEntries } =
      await import('../../server/src/modules/personal/collections');
    const { users } = await import('../../server/src/modules/auth/users');
    const { studySessions } =
      await import('../../server/src/modules/study/collections');
    const { backfillQueueState, hasQueueReadModel } =
      await import('../../server/src/modules/progress/queue-state');
    const { progressSummary } =
      await import('../../server/src/modules/progress/summary');
    const { createReviewSession, submitReviewAnswer } =
      await import('../../server/src/modules/study/review-service');
    const { enrollSavedEntry } =
      await import('../../server/src/modules/transfers/enroll-saved-entry');
    const { progressRouter } =
      await import('../../server/src/modules/progress/router');
    const { workspaceRouter } =
      await import('../../server/src/modules/workspace/router');
    const { refreshPublishedProgress } =
      await import('../../server/src/modules/library/version');
    const now = Date.now();
    const entries = Array.from({ length: 10000 }, (_, i) => ({
      ...sample(),
      id: `word-${String(i).padStart(5, '0')}`,
      _id: `word-${String(i).padStart(5, '0')}`,
      collectionId: i >= 9900 ? ('ielts' as const) : ('daily' as const),
    }));
    await sharedEntries.insertMany(entries);
    await users.insertOne({
      _id: 'owner',
      email: 'test@example.com',
      name: 'Test',
      role: 'learner',
      active: true,
      passwordHash: '',
      createdAt: new Date(),
    });
    await userProgress.insertMany(
      entries.map((entry, i) => ({
        ...initialProgress(entry.id, 0),
        level: ((i % 5) + 1) as 1 | 2 | 3 | 4 | 5,
        nextReviewAt: now - 1000,
        userId: 'owner',
      })),
    );
    await reviewPreferences.insertMany(
      entries
        .filter((_, i) => i % 100 !== 99)
        .map((entry) => ({
          _id: JSON.stringify(['owner', entry.id]),
          userId: 'owner',
          entryId: entry.id,
          reviewEnabled: false,
          updatedAt: 1,
        })),
    );
    // 99% disabled and 99% wrong collection; one eligible IELTS word is last.
    assert.equal(await hasQueueReadModel('owner'), false);
    const baseline = await progressSummary('owner', now);
    const before = await createReviewSession('owner', 10, 'ielts');
    const beforeIds = (await studySessions.findOne({
      _id: before.id,
    }))!.items.map((item) => item.entry.id);
    assert.deepEqual(beforeIds, ['word-09999']);
    await studySessions.deleteOne({ _id: before.id });
    const migration = await backfillQueueState(250);
    assert.equal(migration.updated, 10000);
    assert.deepEqual(await backfillQueueState(250), { updated: 0 });
    assert.equal(await hasQueueReadModel('owner'), true);
    assert.deepEqual(await progressSummary('owner', now), baseline);
    const after = await createReviewSession('owner', 10, 'ielts');
    assert.deepEqual(
      (await studySessions.findOne({ _id: after.id }))!.items.map(
        (item) => item.entry.id,
      ),
      beforeIds,
    );
    const plan = await userProgress
      .find(
        {
          userId: 'owner',
          reviewEnabled: true,
          queueReady: true,
          collectionId: 'ielts',
          nextReviewAt: { $lte: now },
        },
        { projection: { entryId: 1, version: 1, nextReviewAt: 1 } },
      )
      .sort({ nextReviewAt: 1, entryId: 1 })
      .limit(50)
      .explain('executionStats');
    assert.equal(plan.executionStats.nReturned, 1);
    assert.ok(plan.executionStats.totalDocsExamined <= 2);
    assert.ok(plan.executionStats.totalKeysExamined <= 3);
    const duePlan = await userProgress
      .find(
        { userId: 'owner', reviewEnabled: true, nextReviewAt: { $lte: now } },
        { projection: { _id: 0, entryId: 1 } },
      )
      .explain('executionStats');
    assert.equal(duePlan.executionStats.totalDocsExamined, 0);
    assert.equal(duePlan.executionStats.nReturned, 100);
    const levelsPlan = await userProgress
      .aggregate([
        { $match: { userId: 'owner' } },
        { $group: { _id: '$level', count: { $sum: 1 } } },
      ])
      .explain('executionStats');
    const levelsStats =
      levelsPlan.stages?.[0]?.$cursor?.executionStats ??
      levelsPlan.executionStats;
    assert.equal(levelsStats.totalDocsExamined, 0);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = {
        userId: req.headers['x-test-user'],
      } as unknown as Request['session'];
      next();
    });
    app.use('/api/workspace', workspaceRouter);
    app.use('/api/progress', progressRouter);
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
    const origin = `http://127.0.0.1:${address.port}`;
    assert.equal(
      (await fetch(origin + '/api/workspace/bootstrap')).status,
      401,
    );
    const auth = { 'x-test-user': 'owner' };
    const bootstrapResponse = await fetch(origin + '/api/workspace/bootstrap', {
      headers: auth,
    });
    assert.equal(
      bootstrapResponse.headers.get('cache-control'),
      'private, no-store',
    );
    const bootstrap = await bootstrapResponse.json();
    assert.equal(bootstrap.learn, null);
    assert.equal(bootstrap.review.id, after.id);
    assert.deepEqual(Object.keys(bootstrap.review).sort(), [
      'id',
      'index',
      'phase',
      'total',
    ]);
    assert.equal(bootstrap.settings.settings.reviewBatchSize, 10);
    await submitReviewAnswer(
      'owner',
      after.id,
      after.version,
      after.question!.attemptId,
      'hobby',
      false,
    );
    const preserved = await userProgress.findOne({
      userId: 'owner',
      entryId: 'word-09999',
    });
    assert.equal(preserved?.queueSchema, 1);
    assert.equal(preserved?.reviewEnabled, true);
    assert.equal(preserved?.collectionId, 'ielts');
    await studySessions.deleteOne({ _id: after.id });
    const target = entries.at(-1)!;
    const toggle = async (enabled: boolean) => {
      const response = await fetch(
        origin + '/api/progress/' + target.id + '/review-preference',
        {
          method: 'PATCH',
          headers: {
            ...auth,
            Origin: 'http://localhost:3001',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reviewEnabled: enabled }),
        },
      );
      assert.equal(response.status, 200);
      assert.equal(
        (await userProgress.findOne({ userId: 'owner', entryId: target.id }))!
          .reviewEnabled,
        enabled,
      );
    };
    await toggle(false);
    assert.equal((await progressSummary('owner', now)).disabledCount, 9901);
    await assert.rejects(
      createReviewSession('owner', 10, 'ielts'),
      /Không có từ/,
    );
    await toggle(true);
    await userProgress.updateOne(
      { userId: 'owner', entryId: target.id },
      { $set: { nextReviewAt: now + 1, level: 5 } },
    );
    const future = await progressSummary('owner', now);
    assert.equal(future.nextReviewAt, now + 1);
    assert.equal(future.dueCount, 99);
    assert.equal((await progressSummary('owner', now + 2)).dueCount, 100);
    const personal = {
      ...sample(),
      id: 'personal-test',
      collectionId: 'personal' as const,
    };
    await personalEntries.insertOne({
      _id: 'p',
      userId: 'owner',
      entry: personal,
      createdAt: 1,
      updatedAt: 1,
    });
    await reviewPreferences.insertOne({
      _id: JSON.stringify(['owner', personal.id]),
      userId: 'owner',
      entryId: personal.id,
      reviewEnabled: false,
      updatedAt: 1,
    });
    await client.withSession((session) =>
      session.withTransaction(() =>
        enrollSavedEntry('owner', personal, session),
      ),
    );
    const enrolled = await userProgress.findOne({
      userId: 'owner',
      entryId: personal.id,
    });
    assert.equal(enrolled?.reviewEnabled, false);
    assert.equal(enrolled?.queueSchema, 1);
    await userProgress.insertOne({
      ...initialProgress('published-later', 0),
      userId: 'owner',
    });
    await backfillQueueState();
    const published = { ...sample(), id: 'published-later' };
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await sharedEntries.insertOne(
          { _id: published.id, ...published },
          { session },
        );
        await refreshPublishedProgress([published], session);
      }),
    );
    assert.equal(
      (await userProgress.findOne({ userId: 'owner', entryId: published.id }))
        ?.queueReady,
      true,
    );
    await userProgress.deleteOne({ userId: 'owner', entryId: personal.id });
    assert.equal((await progressSummary('owner', now)).learnedCount, 10001);
    assert.equal((await progressSummary('foreign', now)).learnedCount, 0);
    const collectionIds = entries.slice(9900).map((entry) => entry.id);
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await reviewPreferences.updateMany(
          { userId: 'owner', entryId: { $in: collectionIds } },
          { $set: { reviewEnabled: true } },
          { session },
        );
        await userProgress.updateMany(
          { userId: 'owner', entryId: { $in: collectionIds } },
          { $set: { reviewEnabled: true, nextReviewAt: now - 1000 } },
          { session },
        );
      }),
    );
    const batches = [];
    for (const limit of [10, 100] as const) {
      const session = await createReviewSession('owner', limit, 'ielts');
      const stored = await studySessions.findOne({ _id: session.id });
      assert.deepEqual(
        stored!.items.map((item) => item.entry.id),
        collectionIds.slice(0, limit),
      );
      const explained = await userProgress
        .find(
          {
            userId: 'owner',
            reviewEnabled: true,
            queueReady: true,
            collectionId: 'ielts',
            nextReviewAt: { $lte: now },
          },
          { projection: { entryId: 1, version: 1, nextReviewAt: 1 } },
        )
        .sort({ nextReviewAt: 1, entryId: 1 })
        .limit(Math.max(50, limit * 2))
        .explain('executionStats');
      assert.ok(
        explained.executionStats.totalDocsExamined <= Math.max(50, limit * 2),
      );
      batches.push({
        limit,
        docsExamined: explained.executionStats.totalDocsExamined,
        keysExamined: explained.executionStats.totalKeysExamined,
      });
      await studySessions.deleteOne({ _id: session.id });
    }
    const counterSizes = [];
    for (const size of [100, 1000]) {
      const userId = `counter-${size}`;
      await userProgress.insertMany(
        entries
          .slice(0, size)
          .map((entry, i) => ({
            ...initialProgress(entry.id, 0),
            nextReviewAt: i % 2 ? now + 1 : now - 1,
            userId,
          })),
      );
      const beforeMigration = await progressSummary(userId, now);
      await backfillQueueState(250);
      assert.deepEqual(await progressSummary(userId, now), beforeMigration);
      assert.equal((await progressSummary(userId, now + 2)).dueCount, size);
      counterSizes.push(size);
    }
    await userProgress.updateOne(
      { userId: 'owner', entryId: target.id },
      { $unset: { queueSchema: '' } },
    );
    await Promise.all([backfillQueueState(100), toggle(false)]);
    assert.equal(
      (await userProgress.findOne({ userId: 'owner', entryId: target.id }))!
        .reviewEnabled,
      false,
    );
    await mkdir('.browser-check', { recursive: true });
    const report = {
      dataset: 10000,
      counterSizes: [...counterSizes, 10000],
      queueBatchPlans: batches,
      concurrentMigrationToggleVerified: true,
      disabledPercent: 99,
      wrongCollectionPercent: 99,
      queueReturned: 1,
      queueDocsExamined: plan.executionStats.totalDocsExamined,
      queueKeysExamined: plan.executionStats.totalKeysExamined,
      dueDocsExamined: duePlan.executionStats.totalDocsExamined,
      levelsDocsExamined: levelsStats.totalDocsExamined,
      levelsKeysExamined: levelsStats.totalKeysExamined,
      migration,
      bootstrapBytes: Buffer.byteLength(JSON.stringify(bootstrap)),
      indexes: (await userProgress.indexes()).map((index) => ({
        name: index.name,
        key: index.key,
      })),
    };
    await writeFile(
      '.browser-check/scaling-read-model.json',
      JSON.stringify(report, null, 2),
    );
    t.diagnostic(JSON.stringify(report));
  },
);
