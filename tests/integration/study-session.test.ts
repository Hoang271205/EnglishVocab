import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BSON } from 'mongodb';
import { startLocalMongo } from '../helpers/localMongo';
import { sample } from '../fixtures';
import { createMask } from '../../src/domain/cloze';
import { initialProgress } from '../../src/domain/scheduler';

// Self-contained MongoDB replica set. Never loads or writes the configured Atlas DB.
test(
  'study metadata patches preserve real Mongo transactions, windows and retries',
  { timeout: 90000 },
  async (t) => {
    const local = await startLocalMongo(t);
    // Environment is set before importing application database modules.
    globalThis.process.env.MONGODB_URI = local.uri;
    globalThis.process.env.MONGODB_DB = 'session_test';
    globalThis.process.env.SESSION_SECRET =
      'local-session-integration-test-secret-32';
    globalThis.process.env.APP_ORIGIN = 'http://localhost:3001';
    globalThis.process.env.NODE_ENV = 'test';
    const { client, connectMongo } =
      await import('../../server/src/database/mongo');
    await connectMongo();
    t.after(() => client.close());
    const { studySessions, studyReceipts, ensureStudyIndexes } =
      await import('../../server/src/modules/study/collections');
    const { userProgress, reviewPreferences, ensureProgressIndexes } =
      await import('../../server/src/modules/progress/collections');
    const { submitReviewAnswer, changeReviewSession, getReviewSession } =
      await import('../../server/src/modules/study/review-service');
    const { submitLearnAnswer, changeLearnSession, getLearnSession } =
      await import('../../server/src/modules/study/learn-service');
    const { sessionProjection } =
      await import('../../server/src/modules/study/session-window');
    await ensureStudyIndexes();
    await ensureProgressIndexes();
    const entry = sample();
    const now = Date.now();
    const items = Array.from({ length: 100 }, (_, index) => ({
      attemptId: `review-${index}`,
      entry: { ...entry, id: `word-${index}` },
      expectedVersion: 1,
      example: entry.examples[0]!,
      cells: createMask('hobby'),
    }));
    await studySessions.insertOne({
      _id: 'review',
      userId: 'reviewer',
      mode: 'review',
      topicId: null,
      active: true,
      version: 1,
      index: 75,
      phase: 'question',
      paused: false,
      draftAnswer: '',
      createdAt: now,
      items,
      feedback: null,
    });
    await userProgress.insertOne({
      ...initialProgress('word-75', 0),
      userId: 'reviewer',
    });
    const raw = await studySessions.findOne({ _id: 'review' });
    const compact = await studySessions.findOne(
      { _id: 'review' },
      { projection: sessionProjection('review') },
    );
    assert.ok(raw && compact);
    assert.equal(compact.items.length, 2);
    assert.equal(compact.items[0]?.entry.id, 'word-75');
    t.diagnostic(
      JSON.stringify({
        totalItems: 100,
        fullReadBytes: BSON.calculateObjectSize(raw),
        windowReadBytes: BSON.calculateObjectSize(compact),
      }),
    );
    const answered = await submitReviewAnswer(
      'reviewer',
      'review',
      1,
      'review-75',
      'hobby',
      false,
    );
    assert.equal(answered.event.correct, true);
    assert.equal(answered.session.index, 75);
    assert.equal(answered.session.total, 100);
    assert.equal(answered.session.feedback?.entry.id, 'word-75');
    assert.deepEqual(
      await submitReviewAnswer(
        'reviewer',
        'review',
        1,
        'review-75',
        'habit',
        false,
      ),
      answered,
    );
    const next = await changeReviewSession('reviewer', 'review', 2, 'next', '');
    assert.equal(next.question?.attemptId, 'review-76');
    assert.equal((await getReviewSession('reviewer', 'review')).total, 100);
    assert.equal(await studyReceipts.countDocuments({ userId: 'reviewer' }), 1);
    assert.equal(
      (await studySessions.findOne({ _id: 'review' }))?.items.length,
      100,
    );

    const finished = await changeReviewSession(
      'reviewer',
      'review',
      next.version,
      'finish',
      '',
    );
    assert.equal(finished.phase, 'complete');
    assert.equal(finished.total, 100);
    assert.equal(finished.reviewedCount, 1);
    assert.equal(finished.correctCount, 1);
    assert.equal(finished.remainingCount, 24);
    const replayComplete = await submitReviewAnswer(
      'reviewer',
      'review',
      1,
      'review-75',
      'hobby',
      false,
    );
    assert.equal(replayComplete.session.phase, 'complete');
    assert.equal(replayComplete.session.total, 100);
    assert.equal(replayComplete.session.correctCount, 1);

    const { sharedTopics } =
      await import('../../server/src/modules/library/collections');
    const { topicLearning } =
      await import('../../server/src/modules/study/topic-learning');
    await sharedTopics.insertOne({
      _id: 'test-topic',
      id: 'test-topic',
      collectionId: 'daily',
      nameEn: 'Fixture',
      nameVi: 'Fixture',
      order: 1,
      entryIds: items.slice(0, 10).map((item) => item.entry.id),
    });

    // Learning starts at a non-zero index and advances beyond the original read window.
    await studySessions.insertOne({
      _id: 'learn',
      userId: 'learner',
      mode: 'learn',
      topicId: 'test-topic',
      active: true,
      version: 1,
      index: 7,
      phase: 'front',
      paused: false,
      draftAnswer: '',
      createdAt: now,
      items: items.slice(0, 10).map((item, index) => ({
        attemptId: `learn-${index}`,
        entry: item.entry,
        ...(index < 7 ? { skipped: true } : {}),
      })),
    });
    let learn = await getLearnSession('learner', 'learn');
    assert.equal(learn.total, 10);
    assert.equal(learn.skippedCount, 7);
    assert.equal(learn.front?.id, 'word-7');
    learn = await changeLearnSession(
      'learner',
      'learn',
      learn.version,
      'recall',
      '',
    );
    learn = await changeLearnSession(
      'learner',
      'learn',
      learn.version,
      'draft',
      'hob',
    );
    learn = await changeLearnSession(
      'learner',
      'learn',
      learn.version,
      'pause',
      'hob',
    );
    assert.equal(learn.paused, true);
    learn = await changeLearnSession(
      'learner',
      'learn',
      learn.version,
      'resume',
      '',
    );
    assert.equal(learn.draftAnswer, 'hob');
    const retry = await submitLearnAnswer(
      'learner',
      'learn',
      learn.version,
      'learn-7',
      'habit',
    );
    assert.equal(retry.kind, 'retry');
    const correct = await submitLearnAnswer(
      'learner',
      'learn',
      learn.version,
      'learn-7',
      'hobby',
    );
    assert.equal(correct.session.front?.id, 'word-8');
    assert.equal(correct.session.total, 10);
    assert.deepEqual(
      await submitLearnAnswer(
        'learner',
        'learn',
        learn.version,
        'learn-7',
        'hobby',
      ),
      correct,
    );
    learn = await changeLearnSession(
      'learner',
      'learn',
      correct.session.version,
      'skip',
      '',
    );
    assert.equal(learn.front?.id, 'word-9');
    assert.equal(learn.skippedCount, 8);
    assert.equal(
      (
        await topicLearning.findOne({
          userId: 'learner',
          topicId: 'test-topic',
        })
      )?.nextIndex,
      9,
    );
    assert.equal(
      await userProgress.countDocuments({
        userId: 'learner',
        entryId: 'word-8',
      }),
      0,
    );
    const stored = await studySessions.findOne({ _id: 'learn' });
    assert.equal(stored?.items.length, 10);
    assert.ok(stored?.mode === 'learn');
    assert.equal(stored.items[8]?.skipped, true);
    learn = await changeLearnSession(
      'learner',
      'learn',
      learn.version,
      'recall',
      '',
    );
    const last = await submitLearnAnswer(
      'learner',
      'learn',
      learn.version,
      'learn-9',
      'hobby',
    );
    assert.equal(last.session.phase, 'complete');
    assert.equal(last.session.total, 10);
    assert.equal(last.session.attemptId, null);
    assert.equal((await getLearnSession('learner', 'learn')).skippedCount, 8);
    await assert.rejects(getLearnSession('other', 'learn'));
    await assert.rejects(
      changeReviewSession('reviewer', 'review', 1, 'pause', ''),
    );

    await studySessions.insertOne({
      _id: 'concurrent',
      userId: 'concurrent-user',
      mode: 'review',
      topicId: null,
      active: true,
      version: 1,
      index: 0,
      phase: 'question',
      paused: false,
      draftAnswer: '',
      createdAt: now,
      items: [{ ...items[0]!, attemptId: 'concurrent-attempt' }],
      feedback: null,
    });
    await userProgress.insertOne({
      ...initialProgress('word-0', 0),
      userId: 'concurrent-user',
    });
    const [one, two] = await Promise.all([
      submitReviewAnswer(
        'concurrent-user',
        'concurrent',
        1,
        'concurrent-attempt',
        'hobby',
        false,
      ),
      submitReviewAnswer(
        'concurrent-user',
        'concurrent',
        1,
        'concurrent-attempt',
        'hobby',
        false,
      ),
    ]);
    assert.deepEqual(one, two);
    assert.equal(
      await studyReceipts.countDocuments({ userId: 'concurrent-user' }),
      1,
    );
    assert.equal(
      (await userProgress.findOne({ userId: 'concurrent-user' }))?.version,
      2,
    );
    const completed = await changeReviewSession(
      'concurrent-user',
      'concurrent',
      one.session.version,
      'next',
      '',
    );
    assert.equal(completed.total, 1);
    assert.equal(completed.phase, 'complete');
    assert.equal(completed.correctCount, 1);

    await studySessions.insertOne({
      _id: 'skip-last',
      userId: 'skip-user',
      mode: 'learn',
      topicId: null,
      active: true,
      version: 1,
      index: 0,
      phase: 'front',
      paused: false,
      draftAnswer: '',
      createdAt: now,
      items: [{ attemptId: 'skip-attempt', entry }],
    });
    const skipped = await changeLearnSession(
      'skip-user',
      'skip-last',
      1,
      'skip',
      '',
    );
    assert.equal(skipped.phase, 'complete');
    assert.equal(skipped.total, 1);
    assert.equal(skipped.skippedCount, 1);
    assert.equal(
      (await getLearnSession('skip-user', 'skip-last')).skippedCount,
      1,
    );
    assert.equal(await userProgress.countDocuments({ userId: 'skip-user' }), 0);

    // Actual rollback after receipt/progress writes if the final session update fails.
    await studySessions.insertOne({
      _id: 'rollback',
      userId: 'rollback-user',
      mode: 'review',
      topicId: null,
      active: true,
      version: 1,
      index: 0,
      phase: 'question',
      paused: false,
      draftAnswer: '',
      createdAt: now,
      items: [items[0]!],
      feedback: null,
    });
    await userProgress.insertOne({
      ...initialProgress('word-0', 0),
      userId: 'rollback-user',
    });
    const original = studySessions.updateOne.bind(studySessions);
    const mocked = t.mock.method(
      studySessions,
      'updateOne',
      async (...args: Parameters<typeof original>) => {
        if (args[0]._id === 'rollback')
          throw new Error('synthetic session write failure');
        return original(...args);
      },
    );
    await assert.rejects(
      submitReviewAnswer(
        'rollback-user',
        'rollback',
        1,
        'review-0',
        'hobby',
        false,
      ),
      /synthetic/,
    );
    mocked.mock.restore();
    assert.equal(
      await studyReceipts.countDocuments({ userId: 'rollback-user' }),
      0,
    );
    assert.equal(
      (await userProgress.findOne({ userId: 'rollback-user' }))?.version,
      1,
    );
    assert.equal(
      (await studySessions.findOne({ _id: 'rollback' }))?.phase,
      'question',
    );
    await reviewPreferences.insertOne({
      _id: 'disabled',
      userId: 'rollback-user',
      entryId: 'word-0',
      reviewEnabled: false,
      updatedAt: now,
    });
    const originalAggregate = userProgress.aggregate.bind(userProgress);
    let statePipeline: object[] = [];
    const stateSpy = t.mock.method(userProgress, 'aggregate', ((
      pipeline: object[],
      options: object,
    ) => {
      statePipeline = pipeline;
      return originalAggregate(pipeline, options);
    }) as typeof userProgress.aggregate);
    await assert.rejects(
      submitReviewAnswer(
        'rollback-user',
        'rollback',
        1,
        'review-0',
        'hobby',
        false,
      ),
      /tắt ôn/,
    );
    stateSpy.mock.restore();
    const explain =
      await originalAggregate(statePipeline).explain('executionStats');
    const lookup = explain.stages?.find(
      (stage: Record<string, unknown>) => stage.$lookup,
    );
    assert.ok(lookup?.indexesUsed?.length > 0);
    assert.equal(lookup.collectionScans, 0);
    t.diagnostic(
      JSON.stringify({
        progressStateReadIndexes: lookup.indexesUsed,
        preferenceCollectionScans: lookup.collectionScans,
      }),
    );
  },
);
