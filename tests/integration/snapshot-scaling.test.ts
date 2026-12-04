import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import type { Request } from 'express';
import { mkdir, writeFile } from 'node:fs/promises';
import { startLocalMongo } from '../helpers/localMongo';
import { sample } from '../fixtures';
import { snapshotSchema } from '../../src/shared/schemas/snapshot';
import type { Entry } from '../../src/domain/types';

test(
  '15: protocol-1 snapshots remain bounded/owner-scoped and exports stream the same format',
  { timeout: 180000 },
  async (t) => {
    const local = await startLocalMongo(t);
    Object.assign(process.env, {
      MONGODB_URI: local.uri,
      MONGODB_DB: 'snapshot_scaling',
      SESSION_SECRET: 'snapshot-test-secret-at-least-32-characters',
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
    const { sharedEntries } =
      await import('../../server/src/modules/library/collections');
    const { personalEntries } =
      await import('../../server/src/modules/personal/collections');
    const { users } = await import('../../server/src/modules/auth/users');
    const { snapshotCounters } =
      await import('../../server/src/modules/transfers/snapshot-counter');
    const { exportExtensionSnapshot } =
      await import('../../server/src/modules/transfers/snapshot-service');
    const { bumpLibraryVersion } =
      await import('../../server/src/modules/library/version');
    const { notebookRouter } =
      await import('../../server/src/modules/notebook/router');
    const { transfersRouter } =
      await import('../../server/src/modules/transfers/router');
    await users.insertOne({
      _id: 'owner',
      name: 'Test',
      email: 'test@example.com',
      passwordHash: '',
      role: 'learner',
      active: true,
      createdAt: new Date(),
    });
    const shared = { ...sample(), _id: 'shared', id: 'shared' };
    await sharedEntries.insertOne(shared);
    const personal = {
      ...sample(),
      id: 'private',
      collectionId: 'personal' as const,
    };
    await personalEntries.insertMany([
      {
        _id: 'p1',
        userId: 'owner',
        entry: personal,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        _id: 'p2',
        userId: 'foreign',
        entry: { ...personal, id: 'foreign-private' },
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const exports = await Promise.all(
      ['owner', 'owner', 'foreign', 'third'].map((owner) =>
        exportExtensionSnapshot(owner),
      ),
    );
    const ownerVersions = exports
      .slice(0, 2)
      .map((result) => result.version)
      .sort();
    assert.ok(ownerVersions[1]! > ownerVersions[0]!);
    assert.equal(
      (await snapshotCounters.findOne({ _id: 'extension' }))!.version,
      0,
    );
    for (let i = 0; i < exports.length; i++) {
      const value = JSON.parse(exports[i]!.json);
      snapshotSchema.parse(value.snapshot);
      assert.equal(
        Buffer.byteLength(JSON.stringify(value.snapshot)),
        value.summary.bytes,
      );
      const expected =
        i < 2
          ? ['shared', 'private']
          : i === 2
            ? ['shared', 'foreign-private']
            : ['shared'];
      assert.deepEqual(
        value.snapshot.entries.map((entry: Entry) => entry.id),
        expected,
      );
    }
    await personalEntries.deleteOne({ _id: 'p1' });
    assert.deepEqual(
      JSON.parse(
        (await exportExtensionSnapshot('owner')).json,
      ).snapshot.entries.map((entry: Entry) => entry.id),
      ['shared'],
    );
    // A published catalogue version invalidates the immutable public cache immediately.
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await sharedEntries.insertOne(
          { ...sample(), _id: 'new-shared', id: 'new-shared' },
          { session },
        );
        await bumpLibraryVersion(session);
      }),
    );
    assert.deepEqual(
      JSON.parse(
        (await exportExtensionSnapshot('owner')).json,
      ).snapshot.entries.map((entry: Entry) => entry.id),
      ['new-shared', 'shared'],
    );
    await personalEntries.insertOne({
      _id: 'duplicate',
      userId: 'owner',
      entry: { ...personal, id: 'shared' },
      createdAt: 1,
      updatedAt: 1,
    });
    await assert.rejects(exportExtensionSnapshot('owner'), /chưa hợp lệ/);
    await personalEntries.deleteOne({ _id: 'duplicate' });
    const { userProgress, reviewPreferences } =
      await import('../../server/src/modules/progress/collections');
    const { initialProgress } = await import('../../src/domain/scheduler');
    const { importReceipts } =
      await import('../../server/src/modules/transfers/collections');
    await personalEntries.insertOne({
      _id: 'export-private',
      userId: 'owner',
      entry: { ...personal, id: 'export-private' },
      createdAt: 2,
      updatedAt: 2,
    });
    await userProgress.insertOne({
      ...initialProgress('shared', 0),
      userId: 'owner',
      queueSchema: 1,
      collectionId: 'daily',
      queueReady: true,
      reviewEnabled: false,
    });
    await reviewPreferences.insertOne({
      _id: JSON.stringify(['owner', 'shared']),
      userId: 'owner',
      entryId: 'shared',
      reviewEnabled: false,
      updatedAt: 1,
    });
    await importReceipts.insertOne({
      _id: 'saved',
      userId: 'owner',
      entryId: 'new-shared',
      deleted: false,
    } as never);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = {
        userId: req.headers['x-test-user'],
      } as unknown as Request['session'];
      next();
    });
    app.use('/api/notebook', notebookRouter);
    app.use('/api/transfers', transfersRouter);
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
    const headers = { 'x-test-user': 'owner' };
    const legacy = await (
      await fetch(origin + '/api/notebook', { headers })
    ).json();
    const streamed = await (
      await fetch(origin + '/api/notebook/export', { headers })
    ).json();
    assert.equal(streamed.rows.length, 3);
    const byId = (a: { entry: Entry }, b: { entry: Entry }) =>
      a.entry.id.localeCompare(b.entry.id);
    assert.deepEqual(streamed.rows.sort(byId), legacy.rows.sort(byId));
    assert.equal(streamed.format, 'englishvocab-account-export');
    assert.equal(streamed.version, 1);
    const response = await fetch(origin + '/api/transfers/snapshot', {
      method: 'POST',
      headers: {
        ...headers,
        Origin: 'http://localhost:3001',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).snapshot.protocol, 1);
    // 20,000 minimal valid drafts fit below the existing 8MB protocol boundary.
    await sharedEntries.deleteMany({});
    await client.withSession((session) =>
      session.withTransaction(() => bumpLibraryVersion(session)),
    );
    const minimal: Entry = {
      id: 'p',
      revision: 1,
      collectionId: 'personal',
      headword: 'x',
      partOfSpeech: '',
      senseKey: 'x',
      meaningVi: '',
      acceptedLearnAnswers: [],
      cefr: { level: null, status: 'unknown', note: '' },
      pronunciation: { ipa: null, accent: null },
      examples: [],
      provenance: [],
      contentStatus: 'draft',
    };
    const rows = Array.from({ length: 20000 }, (_, i) => ({
      _id: `boundary-${i}`,
      userId: 'boundary',
      entry: { ...minimal, id: `p-${i.toString(36)}` },
      createdAt: 1,
      updatedAt: 1,
    }));
    await personalEntries.insertMany(rows);
    const boundary = await exportExtensionSnapshot('boundary');
    assert.equal(boundary.summary.totalEntries, 20000);
    assert.ok(boundary.summary.bytes < 8000000);
    const padding = 8000000 - boundary.summary.bytes;
    const whole = Math.floor(padding / 10000),
      remainder = padding % 10000;
    await personalEntries.updateMany(
      {
        userId: 'boundary',
        _id: { $in: rows.slice(0, whole).map((row) => row._id) },
      },
      { $set: { 'entry.meaningVi': 'a'.repeat(10000) } },
    );
    await personalEntries.updateOne(
      { _id: rows[whole]!._id },
      { $set: { 'entry.meaningVi': 'a'.repeat(remainder) } },
    );
    const exact = await exportExtensionSnapshot('boundary');
    assert.equal(exact.summary.bytes, 8000000);
    await personalEntries.updateOne(
      { _id: rows[whole]!._id },
      { $set: { 'entry.meaningVi': 'a'.repeat(remainder + 1) } },
    );
    await assert.rejects(exportExtensionSnapshot('boundary'), /8 MB/);
    await personalEntries.updateMany(
      { userId: 'boundary' },
      { $set: { 'entry.meaningVi': '' } },
    );
    await personalEntries.insertOne({
      _id: 'one-too-many',
      userId: 'boundary',
      entry: { ...minimal, id: 'extra' },
      createdAt: 1,
      updatedAt: 1,
    });
    await assert.rejects(exportExtensionSnapshot('boundary'), /20.000/);
    await personalEntries.deleteOne({ _id: 'one-too-many' });
    await personalEntries.updateMany(
      {
        userId: 'boundary',
        _id: { $in: rows.slice(0, 200).map((row) => row._id) },
      },
      { $set: { 'entry.meaningVi': 'ấ'.repeat(10000) } },
    );
    await assert.rejects(exportExtensionSnapshot('boundary'), /8 MB/);
    // Repeated exports never modify the legacy global sequence.
    assert.equal(
      (await snapshotCounters.findOne({ _id: 'extension' }))!.version,
      0,
    );
    await mkdir('.browser-check', { recursive: true });
    const report = {
      countBoundary: 20000,
      snapshotBytes: boundary.summary.bytes,
      exactByteBoundaryAccepted: exact.summary.bytes,
      oneByteOverBoundaryRejected: true,
      overCountRejected: true,
      overBytesRejected: true,
      concurrentOwners: 3,
      sameOwnerVersionsMonotonic: true,
      globalCounterUnchanged: true,
      staleDeleteVerified: true,
      catalogueVersionInvalidationVerified: true,
      streamMatchesLegacy: true,
    };
    await writeFile(
      '.browser-check/snapshot-scaling.json',
      JSON.stringify(report, null, 2),
    );
    t.diagnostic(JSON.stringify(report));
  },
);
