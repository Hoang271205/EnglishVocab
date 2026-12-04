import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  withRequestTiming,
  timeStage,
  requestTiming,
  recordTiming,
} from '../server/src/observability/timing';

test('timing context isolates concurrent requests and counts retried stages', async () => {
  const [first, second] = await Promise.all([
    withRequestTiming(async () => {
      await timeStage('attempt', async () => {
        await Promise.resolve();
      });
      await timeStage('attempt', async () => {});
      recordTiming('db_checkout', 4);
      return requestTiming();
    }),
    withRequestTiming(async () => {
      await timeStage('other', async () => {});
      return requestTiming();
    }),
  ]);
  assert.equal(first?.counts.attempt, 2);
  assert.equal(first?.stages.db_checkout, 4);
  assert.equal(first?.counts.other, undefined);
  assert.equal(second?.counts.attempt, undefined);
  assert.equal(second?.counts.other, 1);
  assert.equal(requestTiming(), undefined);
});

test('timing survives nested entrypoint middleware and rejected operations', async () => {
  await withRequestTiming(async () => {
    await timeStage('connect', async () => {});
    await withRequestTiming(async () => {
      await assert.rejects(
        timeStage('write', async () => {
          throw new Error('synthetic');
        }),
      );
      assert.equal(requestTiming()?.counts.connect, 1);
      assert.equal(requestTiming()?.counts.write, 1);
    });
  });
});
