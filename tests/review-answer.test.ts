import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { BSON } from 'mongodb';
import { sample } from './fixtures';
import { createMask } from '../src/domain/cloze';
import { HOUR, initialProgress } from '../src/domain/scheduler';
import type {
  ReviewSession,
  StudyReceipt,
} from '../server/src/modules/study/collections';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/review_answer_test';
process.env.MONGODB_DB = 'review_answer_test';
process.env.SESSION_SECRET = 'review-answer-test-secret-at-least-32-characters';
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.NODE_ENV = 'test';
const { client } = await import('../server/src/database/mongo');
const { userProgress, reviewPreferences } =
  await import('../server/src/modules/progress/collections');
const { studySessions, studyReceipts } =
  await import('../server/src/modules/study/collections');
const { finishReview } =
  await import('../server/src/modules/study/finish-review');
const { submitReviewAnswer, changeReviewSession } =
  await import('../server/src/modules/study/review-service');

// Transaction mock verifies service contracts and patch payloads, not Mongo isolation.
function fixture(t: TestContext, count = 10) {
  const now = 10 * HOUR;
  t.mock.method(Date, 'now', () => now);
  const entry = sample();
  let session: ReviewSession = {
    _id: 'session',
    userId: 'owner',
    mode: 'review',
    topicId: null,
    active: true,
    version: 1,
    index: 0,
    phase: 'question',
    paused: false,
    draftAnswer: '',
    createdAt: now - HOUR,
    feedback: null,
    items: Array.from({ length: count }, (_, index) => ({
      attemptId: `attempt-${index}`,
      entry: { ...entry, id: `word-${index}` },
      expectedVersion: 1,
      example: entry.examples[0]!,
      cells: createMask('hobby'),
    })),
  };
  let progress = initialProgress('word-0', 0);
  const receipts: StudyReceipt[] = [];
  const patches: Record<string, unknown>[] = [];
  let disabled = false;
  let failSessionWrite = false;
  let committed = false;
  t.mock.method(
    client,
    'withSession',
    async (work: (s: unknown) => Promise<unknown>) =>
      work({
        withTransaction: async (body: () => Promise<unknown>) => {
          const before = structuredClone({ session, progress, receipts });
          try {
            const value = await body();
            committed = true;
            return value;
          } catch (error) {
            session = before.session;
            progress = before.progress;
            receipts.splice(0, receipts.length, ...before.receipts);
            throw error;
          }
        },
      }),
  );
  t.mock.method(
    studySessions,
    'findOne',
    async (filter: { userId: string }, options?: { projection?: object }) => {
      if (filter.userId !== session.userId) return null;
      if (options?.projection) {
        const { items, ...metadata } = structuredClone(session);
        return {
          ...metadata,
          items: items.slice(session.index, session.index + 2),
          itemOffset: session.index,
          itemCount: items.length,
        };
      }
      return structuredClone(session);
    },
  );
  t.mock.method(
    studyReceipts,
    'findOne',
    async (filter: { _id: string }) =>
      receipts.find((receipt) => receipt._id === filter._id) ?? null,
  );
  t.mock.method(reviewPreferences, 'findOne', async () =>
    disabled ? { reviewEnabled: false } : null,
  );
  t.mock.method(userProgress, 'findOne', async () => structuredClone(progress));
  t.mock.method(
    userProgress,
    'aggregate',
    (pipeline: { $match?: { userId: string; entryId: string } }[]) => {
      assert.deepEqual(pipeline[0]?.$match, {
        userId: 'owner',
        entryId: 'word-0',
      });
      return {
        toArray: async () => [
          {
            ...structuredClone(progress),
            disabledPreference: disabled ? [{ _id: 'disabled' }] : [],
          },
        ],
      };
    },
  );
  t.mock.method(
    userProgress,
    'updateOne',
    async (_filter: unknown, update: { $set: typeof progress }) => {
      progress = structuredClone(update.$set);
      return { matchedCount: 1 };
    },
  );
  t.mock.method(studyReceipts, 'countDocuments', async () => receipts.length);
  t.mock.method(studyReceipts, 'insertOne', async (receipt: StudyReceipt) => {
    receipts.push(structuredClone(receipt));
    return { acknowledged: true, insertedId: receipt._id };
  });
  t.mock.method(studySessions, 'replaceOne', async () => {
    throw new Error('Full replacement forbidden');
  });
  t.mock.method(
    studySessions,
    'updateOne',
    async (
      filter: { version: number; userId: string; active: boolean },
      update: { $set: Partial<ReviewSession> },
    ) => {
      if (
        failSessionWrite ||
        filter.version !== session.version ||
        filter.userId !== session.userId ||
        !session.active
      )
        return { matchedCount: 0 };
      patches.push(structuredClone(update));
      session = { ...session, ...structuredClone(update.$set) };
      return { matchedCount: 1 };
    },
  );
  return {
    state: () => ({ session, progress, receipts, patches, committed }),
    disable: () => {
      disabled = true;
    },
    failWrite: () => {
      failSessionWrite = true;
    },
  };
}

for (const [answer, forgotten, correct] of [
  ['hobby', false, true],
  ['habit', false, false],
  ['', true, false],
] as const) {
  test(`review answer ${answer || 'forgotten'} commits feedback, progress and one receipt`, async (t) => {
    const f = fixture(t);
    const before = structuredClone(f.state().session.items);
    const result = await submitReviewAnswer(
      'owner',
      'session',
      1,
      'attempt-0',
      answer,
      forgotten,
    );
    assert.equal(f.state().committed, true);
    assert.equal(result.event.correct, correct);
    assert.equal(result.session.phase, 'feedback');
    assert.equal(result.session.version, 2);
    assert.equal(result.session.total, 10);
    assert.equal(f.state().receipts.length, 1);
    assert.deepEqual(f.state().session.items, before);
    assert.deepEqual(f.state().progress, result.progress);
    assert.deepEqual(Object.keys(f.state().patches[0]!.$set as object).sort(), [
      'draftAnswer',
      'feedback',
      'phase',
      'version',
    ]);
  });
}

test('retrying an acknowledged attempt replays without another write', async (t) => {
  const f = fixture(t);
  const first = await submitReviewAnswer(
    'owner',
    'session',
    1,
    'attempt-0',
    'hobby',
    false,
  );
  const repeated = await submitReviewAnswer(
    'owner',
    'session',
    1,
    'attempt-0',
    'habit',
    false,
  );
  assert.deepEqual(repeated, first);
  assert.equal(f.state().receipts.length, 1);
  assert.equal(f.state().patches.length, 1);
});

test('stale versions, foreign users and disabled reviews cannot change progress', async (t) => {
  const f = fixture(t);
  const before = structuredClone(f.state().progress);
  await assert.rejects(
    submitReviewAnswer('owner', 'session', 2, 'attempt-0', 'hobby', false),
  );
  await assert.rejects(
    submitReviewAnswer('other', 'session', 1, 'attempt-0', 'hobby', false),
  );
  f.disable();
  await assert.rejects(
    submitReviewAnswer('owner', 'session', 1, 'attempt-0', 'hobby', false),
  );
  assert.deepEqual(f.state().progress, before);
  assert.equal(f.state().receipts.length, 0);
});

test('session update conflicts reject the transaction instead of returning success', async (t) => {
  const f = fixture(t);
  const before = structuredClone(f.state().progress);
  f.failWrite();
  await assert.rejects(
    submitReviewAnswer('owner', 'session', 1, 'attempt-0', 'hobby', false),
    /Phiên vừa thay đổi/,
  );
  assert.equal(f.state().committed, false);
  assert.deepEqual(f.state().progress, before);
  assert.equal(f.state().receipts.length, 0);
});

test('review pause, resume and next preserve immutable items with version checks', async (t) => {
  const f = fixture(t);
  await changeReviewSession('owner', 'session', 1, 'pause', 'hob');
  assert.equal(f.state().session.draftAnswer, 'hob');
  assert.equal(f.state().session.paused, true);
  await changeReviewSession('owner', 'session', 2, 'resume', '');
  await submitReviewAnswer('owner', 'session', 3, 'attempt-0', 'hobby', false);
  const next = await changeReviewSession('owner', 'session', 4, 'next', '');
  assert.equal(next.index, 1);
  assert.equal(next.phase, 'question');
  assert.equal(next.question?.attemptId, 'attempt-1');
  assert.ok(
    f.state().patches.every((patch) => !('items' in (patch.$set as object))),
  );
});

test('answer write size stays constant for 10 and 100 item batches', async (t) => {
  const small = fixture(t, 10);
  await submitReviewAnswer('owner', 'session', 1, 'attempt-0', 'hobby', false);
  const smallBytes = BSON.calculateObjectSize(small.state().patches[0]!);
  const large = fixture(t, 100);
  await submitReviewAnswer('owner', 'session', 1, 'attempt-0', 'hobby', false);
  assert.equal(BSON.calculateObjectSize(large.state().patches[0]!), smallBytes);
  assert.ok(smallBytes < BSON.calculateObjectSize(large.state().session) / 10);
  t.diagnostic(
    JSON.stringify({
      fixture: '100-item-session',
      patchBytes: smallBytes,
      previousFullSessionBytes: BSON.calculateObjectSize(large.state().session),
    }),
  );
});

test('finishing early patches metadata and retries leave progress and receipts unchanged', async (t) => {
  const f = fixture(t);
  await submitReviewAnswer('owner', 'session', 1, 'attempt-0', 'hobby', false);
  const before = structuredClone(f.state());
  const finished = await finishReview('owner', 'session', 2);
  assert.equal(finished.phase, 'complete');
  assert.equal(finished.active, false);
  assert.equal(finished.reviewedCount, 1);
  assert.equal(finished.remainingCount, 9);
  assert.deepEqual(f.state().session.items, before.session.items);
  assert.deepEqual(f.state().progress, before.progress);
  assert.deepEqual(f.state().receipts, before.receipts);
  assert.equal(
    (await finishReview('owner', 'session', 2)).version,
    finished.version,
  );
});

test('replaying an earlier attempt returns the current question and full batch count', async (t) => {
  const f = fixture(t);
  const first = await submitReviewAnswer(
    'owner',
    'session',
    1,
    'attempt-0',
    'hobby',
    false,
  );
  await changeReviewSession('owner', 'session', 2, 'next', '');
  const replay = await submitReviewAnswer(
    'owner',
    'session',
    1,
    'attempt-0',
    'hobby',
    false,
  );
  assert.deepEqual(replay.event, first.event);
  assert.equal(replay.session.index, 1);
  assert.equal(replay.session.total, 10);
  assert.equal(replay.session.question?.attemptId, 'attempt-1');
  assert.equal(f.state().receipts.length, 1);
});
