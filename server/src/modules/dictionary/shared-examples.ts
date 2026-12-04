import { recordTiming, timeStage } from '../../observability/timing.js';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../../database/mongo.js';
import type { ExampleSuggestionInput } from '../../../../src/dictionary/exampleSuggestion.js';

const cache = db.collection<{
  _id: string;
  sentence: string | null;
  expiresAt: Date;
  updatedAt: Date;
}>('example_cache');
const jobs = db.collection<{ _id: string; token: string; expiresAt: Date }>(
  'example_jobs',
);
const capacity = db.collection<{
  _id: string;
  leases: { token: string; expiresAt: number }[];
}>('provider_capacity');
export async function ensureExampleIndexes() {
  await cache.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await cache.createIndex({ updatedAt: -1, _id: -1 });
  await jobs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}
export class ExampleBusyError extends Error {}
export function exampleCacheKey(input: ExampleSuggestionInput, model: string) {
  return createHash('sha256')
    .update(JSON.stringify(['example-schema-1-prompt-1', model, input]))
    .digest('hex');
}
export async function acquireProviderSlot(token: string, now = Date.now()) {
  const active = {
    $filter: {
      input: { $ifNull: ['$leases', []] },
      as: 'lease',
      cond: { $gt: ['$$lease.expiresAt', now] },
    },
  };
  const result = await capacity.findOneAndUpdate(
    { _id: 'examples' },
    [
      {
        $set: {
          leases: {
            $let: {
              vars: { active },
              in: {
                $cond: [
                  { $lt: [{ $size: '$$active' }, 16] },
                  {
                    $concatArrays: [
                      '$$active',
                      [{ token, expiresAt: now + 30000 }],
                    ],
                  },
                  '$$active',
                ],
              },
            },
          },
        },
      },
    ],
    { upsert: true, returnDocument: 'after' },
  );
  return !!result?.leases.some((lease) => lease.token === token);
}
export async function releaseProviderSlot(token: string) {
  await capacity.updateOne(
    { _id: 'examples' },
    { $pull: { leases: { token } } },
  );
}

export async function sharedExample(
  input: ExampleSuggestionInput,
  model: string,
  generate: () => Promise<string | null>,
  waitMs = 9500,
) {
  const key = exampleCacheKey(input, model),
    token = randomUUID(),
    deadline = Date.now() + waitMs;
  while (true) {
    const now = Date.now();
    const hit = await cache.findOne({
      _id: key,
      expiresAt: { $gt: new Date(now) },
    });
    if (hit) {
      recordTiming('example_cache_hit', 0);
      return hit.sentence;
    }
    let acquired = false;
    try {
      // Expired jobs need not wait for asynchronous Mongo TTL deletion.
      await jobs.deleteOne({ _id: key, expiresAt: { $lte: new Date(now) } });
      await jobs.insertOne({
        _id: key,
        token,
        expiresAt: new Date(now + 30000),
      });
      acquired = true;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    if (acquired) {
      recordTiming('example_cache_miss', 0);
      let slot = false;
      try {
        slot = await acquireProviderSlot(token);
        if (!slot) {
          recordTiming('example_capacity_rejected', 0);
          throw new ExampleBusyError('Provider busy');
        }
        const sentence = await timeStage('example_provider', generate);
        {
          await cache.updateOne(
            { _id: key },
            {
              $set: {
                sentence,
                updatedAt: new Date(),
                expiresAt: new Date(
                  Date.now() + (sentence ? 6 * 3600000 : 30000),
                ),
              },
            },
            { upsert: true },
          );
          const cutoff = await cache
            .find()
            .sort({ updatedAt: -1, _id: -1 })
            .skip(500)
            .limit(1)
            .next();
          if (cutoff)
            await cache.deleteMany({
              $or: [
                { updatedAt: { $lt: cutoff.updatedAt } },
                { updatedAt: cutoff.updatedAt, _id: { $lte: cutoff._id } },
              ],
            });
        }
        return sentence;
      } finally {
        try {
          if (slot) await releaseProviderSlot(token);
        } finally {
          await jobs.deleteOne({ _id: key, token });
        }
      }
    }
    if (Date.now() >= deadline) throw new ExampleBusyError('Example pending');
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
