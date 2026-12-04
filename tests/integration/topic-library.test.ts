import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import type { Request } from 'express';
import { startLocalMongo } from '../helpers/localMongo';
import { sample } from '../fixtures';
import { initialProgress } from '../../src/domain/scheduler';

test(
  'topic summaries isolate collection/account and preview preserves ready-entry order',
  { timeout: 90000 },
  async (t) => {
    const local = await startLocalMongo(t);
    Object.assign(process.env, {
      MONGODB_URI: local.uri,
      MONGODB_DB: 'topic_perf',
      SESSION_SECRET: 'topic-test-secret-at-least-32-characters',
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
    const { sharedEntries, sharedTopics } =
      await import('../../server/src/modules/library/collections');
    const { userProgress } =
      await import('../../server/src/modules/progress/collections');
    const { topicLearning } =
      await import('../../server/src/modules/study/topic-learning');
    const { users } = await import('../../server/src/modules/auth/users');
    const { loadTopicSummaries } =
      await import('../../server/src/modules/library/topic-summaries');
    const { libraryRouter } =
      await import('../../server/src/modules/library/router');
    const words = ['a', 'b', 'c', 'draft'].map((id) => ({
      ...sample(),
      id,
      _id: id,
      contentStatus: id === 'draft' ? ('draft' as const) : ('ready' as const),
    }));
    await sharedEntries.insertMany(words);
    const topic = {
      id: 'daily-001',
      _id: 'daily-001',
      collectionId: 'daily' as const,
      nameEn: 'Daily',
      nameVi: 'Hằng ngày',
      order: 1,
      entryIds: ['b', 'a', 'draft', 'missing', 'c'],
    };
    await sharedTopics.insertMany([
      topic,
      {
        ...topic,
        id: 'ielts-001',
        _id: 'ielts-001',
        collectionId: 'ielts',
        entryIds: ['other'],
      },
    ]);
    await users.insertOne({
      _id: 'owner',
      email: 'test@example.com',
      name: 'Test',
      role: 'learner',
      active: true,
      passwordHash: '',
      createdAt: new Date(),
    });
    await userProgress.insertMany([
      { ...initialProgress('c', 0), userId: 'owner' },
      { ...initialProgress('a', 0), userId: 'foreign' },
    ]);
    await topicLearning.insertOne({
      _id: 'cursor',
      userId: 'owner',
      topicId: topic.id,
      nextIndex: 2,
      updatedAt: 0,
    });
    const before = await loadTopicSummaries('owner', 'daily');
    assert.deepEqual(before, [
      {
        id: topic.id,
        collectionId: 'daily',
        nameEn: topic.nameEn,
        nameVi: topic.nameVi,
        order: 1,
        total: 5,
        learned: 1,
        processed: 3,
      },
    ]);
    await userProgress.insertMany(
      Array.from({ length: 10000 }, (_, i) => ({
        ...initialProgress(`unrelated-${i}`, 0),
        userId: 'owner',
      })),
    );
    await topicLearning.insertMany(
      Array.from({ length: 1000 }, (_, i) => ({
        _id: `unrelated-${i}`,
        userId: 'owner',
        topicId: `unrelated-${i}`,
        nextIndex: 10,
        updatedAt: 0,
      })),
    );
    assert.deepEqual(await loadTopicSummaries('owner', 'daily'), before);
    assert.equal((await loadTopicSummaries('foreign', 'daily'))[0]?.learned, 1);
    // Cached catalogue never caches personal counters. Learning/import updates appear immediately.
    await userProgress.insertOne({
      ...initialProgress('a', 0),
      userId: 'owner',
    });
    assert.equal((await loadTopicSummaries('owner', 'daily'))[0]?.learned, 2);
    await topicLearning.updateOne(
      { _id: 'cursor' },
      { $set: { nextIndex: 4 } },
    );
    assert.equal((await loadTopicSummaries('owner', 'daily'))[0]?.processed, 5);
    const explain = await userProgress
      .find(
        { userId: 'owner', entryId: { $in: topic.entryIds } },
        { projection: { _id: 0, entryId: 1 } },
      )
      .explain('executionStats');
    assert.equal(explain.executionStats.totalDocsExamined, 0);
    assert.ok(explain.executionStats.totalKeysExamined < 20);
    const positions = await topicLearning
      .find({ userId: 'owner', topicId: { $in: [topic.id] } })
      .explain('executionStats');
    assert.equal(positions.executionStats.totalDocsExamined, 1);
    const app = express();
    app.use((req, _res, next) => {
      req.session = {
        userId: req.headers['x-test-user'],
      } as unknown as Request['session'];
      next();
    });
    app.use('/api/library', libraryRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((ok) => server.once('listening', ok));
    t.after(() => new Promise<void>((ok) => server.close(() => ok())));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}/api/library`;
    const get = (path: string) =>
      fetch(origin + path, { headers: { 'x-test-user': 'owner' } });
    assert.equal(
      (await fetch(origin + '/topics/daily-001/preview')).status,
      401,
    );
    assert.equal((await get('/topics/absent/preview')).status, 404);
    const preview = await (await get('/topics/daily-001/preview')).json();
    const full = await (await get('/topics/daily-001/entries')).json();
    assert.deepEqual(
      preview.entries.map((e: { id: string }) => e.id),
      ['b', 'a', 'c'],
    );
    assert.deepEqual(Object.keys(preview.entries[0]).sort(), [
      'headword',
      'id',
      'meaningVi',
      'partOfSpeech',
    ]);
    assert.ok(full.entries[0].examples.length);
    const oldSummary = [
      { ...topic, _id: undefined, total: 5, learned: 1, processed: 3 },
    ];
    t.diagnostic(
      JSON.stringify({
        summaryBytesBefore: Buffer.byteLength(JSON.stringify(oldSummary)),
        summaryBytesAfter: Buffer.byteLength(JSON.stringify(before)),
        previewBytesBefore: Buffer.byteLength(JSON.stringify(full)),
        previewBytesAfter: Buffer.byteLength(JSON.stringify(preview)),
        progressDocsExamined: explain.executionStats.totalDocsExamined,
        progressKeysExamined: explain.executionStats.totalKeysExamined,
      }),
    );
    const summaries = await get('/topic-summaries?collection=daily');
    assert.equal(summaries.headers.get('cache-control'), 'private, no-store');
    assert.equal((await summaries.json()).topics[0].entryIds, undefined);
  },
);
