import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { MongoClient } from 'mongodb';

// Owns an isolated, loopback-only replica set and its temporary files.
export async function startLocalMongo(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'englishvocab-session-test-'));
  const listener = createServer();
  await new Promise<void>((ok) => listener.listen(0, '127.0.0.1', ok));
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((ok) => listener.close(() => ok()));
  const process = spawn(
    'mongod',
    [
      '--dbpath',
      dir,
      '--port',
      String(port),
      '--bind_ip',
      '127.0.0.1',
      '--replSet',
      'perfTest',
      '--logpath',
      join(dir, 'mongod.log'),
    ],
    { stdio: 'ignore' },
  );
  let exited = false;
  process.once('exit', () => {
    exited = true;
  });
  let spawnError: Error | undefined;
  process.once('error', (error) => {
    spawnError = error;
  });
  const control = new MongoClient(
    `mongodb://127.0.0.1:${port}/?directConnection=true`,
    { serverSelectionTimeoutMS: 1000 },
  );
  t.after(async () => {
    await control.close();
    if (!exited && process.pid) {
      const stopped = new Promise<void>((ok) =>
        process.once('exit', () => ok()),
      );
      process.kill('SIGTERM');
      await stopped;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const pause = () => new Promise<void>((ok) => setTimeout(ok, 200));
  const deadline = Date.now() + 40000;
  while (true) {
    if (spawnError) throw spawnError;
    if (exited) throw new Error('Local mongod exited before startup');
    try {
      await control.connect();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await pause();
    }
  }
  await control.db('admin').command({
    replSetInitiate: {
      _id: 'perfTest',
      members: [{ _id: 0, host: `127.0.0.1:${port}` }],
    },
  });
  while (!(await control.db('admin').command({ hello: 1 })).isWritablePrimary) {
    assert.ok(Date.now() < deadline, 'Replica set failed to elect primary');
    await pause();
  }

  return { uri: `mongodb://127.0.0.1:${port}/?replicaSet=perfTest` };
}
