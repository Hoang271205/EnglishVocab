import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startLocalMongo } from '../helpers/localMongo';
import { sample } from '../fixtures';
import { initialProgress } from '../../src/domain/scheduler';

test(
  'notebook query preserves exact filters/counts and bounds preference joins',
  { timeout: 180000 },
  async (t) => {
    const local = await startLocalMongo(t);
    process.env.MONGODB_URI = local.uri;
    process.env.MONGODB_DB = 'notebook_perf';
    process.env.SESSION_SECRET =
      'notebook-performance-test-secret-32-characters';
    process.env.APP_ORIGIN = 'http://localhost:3001';
    process.env.NODE_ENV = 'test';
    const { client, connectMongo } =
      await import('../../server/src/database/mongo');
    await connectMongo();
    t.after(() => client.close());
    const { prepareDatabase } =
      await import('../../server/src/database/prepare');
    await prepareDatabase();
    const { sharedEntries } =
      await import('../../server/src/modules/library/collections');
    const { personalEntries } =
      await import('../../server/src/modules/personal/collections');
    const { userProgress, reviewPreferences } =
      await import('../../server/src/modules/progress/collections');
    const { importReceipts } =
      await import('../../server/src/modules/transfers/collections');
    const { listNotebook, notebookQuery } =
      await import('../../server/src/modules/notebook/list');
    const { baselineNotebook } = await import('../helpers/notebookBaseline');
    const entry = sample(),
      now = Date.now();
    const shared = Array.from({ length: 10000 }, (_, i) => ({
      ...entry,
      _id: `word-${String(i).padStart(5, '0')}`,
      id: `word-${String(i).padStart(5, '0')}`,
      meaningVi: i % 2 ? 'sở thích' : 'học tập',
      cefr: { ...entry.cefr, level: i % 2 ? ('A2' as const) : ('B1' as const) },
    }));
    await sharedEntries.insertMany(shared);
    await userProgress.insertMany(
      shared.map((e, i) => ({
        ...initialProgress(e.id, 0),
        userId: 'owner',
        level: ((i % 5) + 1) as 1 | 2 | 3 | 4 | 5,
        nextReviewAt: i % 3 ? now - 100000 : now + 1000000,
      })),
    );
    await personalEntries.insertMany(
      Array.from({ length: 120 }, (_, i) => ({
        _id: `p-${i}`,
        userId: 'owner',
        entry: {
          ...entry,
          id: `personal-${i}`,
          collectionId: 'personal' as const,
          contentStatus: i % 2 ? ('ready' as const) : ('draft' as const),
        },
        createdAt: 0,
        updatedAt: 0,
      })),
    );
    await userProgress.insertOne({
      ...initialProgress('deleted-word', 0),
      userId: 'owner',
    });
    await userProgress.insertOne({
      ...initialProgress('personal-1', 0),
      userId: 'owner',
    });
    await importReceipts.insertOne({
      _id: 'capture',
      userId: 'owner',
      entryId: shared[0]!.id,
      deleted: false,
    } as never);
    await reviewPreferences.insertMany(
      shared
        .filter((_, i) => i % 4 === 0)
        .map((e) => ({
          _id: e.id,
          userId: 'owner',
          entryId: e.id,
          reviewEnabled: false,
          updatedAt: 0,
        })),
    );
    await personalEntries.insertOne({
      _id: 'foreign',
      userId: 'other',
      entry: { ...entry, id: 'personal-foreign', collectionId: 'personal' },
      createdAt: 0,
      updatedAt: 0,
    });
    const cases = [
      {},
      { page: 100 },
      { search: 'so thich' },
      { search: '.*' },
      { scope: 'personal' },
      { scope: 'personal', status: 'draft' },
      { scope: 'personal', status: 'unlearned' },
      { dueOnly: 'true' },
      { dueOnly: 'true', status: 'unlearned' },
      { cefr: 'B1', level: '3' },
      { status: 'mastered' },
      { status: 'reviewing', level: '5' },
      { scope: 'personal', dueOnly: 'true' },
    ];
    const measurements: { query: object; beforeMs: number; afterMs: number }[] =
      [];
    for (const raw of cases) {
      const query = notebookQuery.parse(raw);
      const started = performance.now();
      const before = await baselineNotebook('owner', query);
      const between = performance.now();
      const after = await listNotebook('owner', query);
      measurements.push({
        query: raw,
        beforeMs: Math.round(between - started),
        afterMs: Math.round(performance.now() - between),
      });
      assert.deepEqual(after, before, JSON.stringify(raw));
    }
    for (const size of [100, 1000]) {
      const owner = `owner-${size}`;
      await userProgress.insertMany(
        shared
          .slice(0, size)
          .map((entry) => ({ ...initialProgress(entry.id, 0), userId: owner })),
      );
      for (const raw of cases) {
        const query = notebookQuery.parse(raw);
        assert.deepEqual(
          await listNotebook(owner, query),
          await baselineNotebook(owner, query),
          `${size}: ${JSON.stringify(raw)}`,
        );
      }
    }
    const original = userProgress.aggregate.bind(userProgress);
    let pipeline: object[] = [];
    const spy = t.mock.method(userProgress, 'aggregate', ((
      p: object[],
      options: object,
    ) => {
      pipeline = p;
      return original(p, options);
    }) as typeof userProgress.aggregate);
    const query = notebookQuery.parse({ search: 'absent-search' });
    await baselineNotebook('owner', query);
    const beforePlan = await original(pipeline).explain('executionStats');
    await listNotebook('owner', query);
    const afterPlan = await original(pipeline).explain('executionStats');
    spy.mock.restore();
    const joins = (plan: typeof beforePlan) =>
      JSON.stringify(plan).match(/"from":"personal_entries"/g)?.length ?? 0;
    assert.ok(joins(beforePlan) > 0);
    assert.equal(joins(afterPlan), 0);
    t.diagnostic(
      JSON.stringify({
        dataset: 10000,
        measurements,
        queries: cases.length,
        personalLookupStagesBefore: joins(beforePlan),
        personalLookupStagesAfter: joins(afterPlan),
        beforeExplain: beforePlan.stages
          ?.filter((s: Record<string, unknown>) => s.$lookup)
          .map((s: Record<string, unknown>) => ({
            docs: s.totalDocsExamined,
            keys: s.totalKeysExamined,
          })),
        afterExplain: afterPlan.stages
          ?.filter((s: Record<string, unknown>) => s.$lookup)
          .map((s: Record<string, unknown>) => ({
            docs: s.totalDocsExamined,
            keys: s.totalKeysExamined,
          })),
      }),
    );
  },
);
