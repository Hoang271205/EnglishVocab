import type { ClientSession } from 'mongodb';
import type { Entry } from '../../../../src/domain/types.js';
import { client } from '../../database/mongo.js';
import { userProgress, reviewPreferences } from './collections.js';
import { sharedEntries } from '../library/collections.js';
import { personalEntries } from '../personal/collections.js';

export async function queueFields(
  userId: string,
  entry: Entry,
  session: ClientSession,
) {
  const preference = await reviewPreferences.findOne(
    { userId, entryId: entry.id },
    { session, projection: { reviewEnabled: 1 } },
  );
  return {
    queueSchema: 1 as const,
    collectionId: entry.collectionId,
    queueReady: entry.contentStatus === 'ready' && entry.examples.length > 0,
    reviewEnabled: preference?.reviewEnabled !== false,
  };
}
// Unmigrated accounts retain the original authoritative lookup path.
export async function hasQueueReadModel(
  userId: string,
  session?: ClientSession,
) {
  return !(await userProgress.findOne(
    { userId, queueSchema: { $ne: 1 } },
    { ...(session ? { session } : {}), projection: { _id: 0, queueSchema: 1 } },
  ));
}

// Bounded, resumable migration. Toggle/create writers update progress in the same
// transaction, so concurrent changes conflict/retry rather than stale-overwrite.
export async function backfillQueueState(batchSize = 100) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
    throw new Error('Migration batch size must be 1–1000');
  let updated = 0;
  while (true) {
    const count = await client.withSession((session) =>
      session.withTransaction(async () => {
        const rows = await userProgress
          .find({ queueSchema: { $ne: 1 } }, { session })
          .limit(batchSize)
          .toArray();
        if (!rows.length) return 0;
        const ids = rows.map((row) => row.entryId),
          owners = [...new Set(rows.map((row) => row.userId))];
        const shared = await sharedEntries
          .find({ _id: { $in: ids } }, { session })
          .toArray();
        const personal = await personalEntries
          .find(
            { userId: { $in: owners }, 'entry.id': { $in: ids } },
            { session },
          )
          .toArray();
        const preferences = await reviewPreferences
          .find({ userId: { $in: owners }, entryId: { $in: ids } }, { session })
          .toArray();
        const sharedById = new Map(shared.map((entry) => [entry.id, entry]));
        const key = (owner: string, id: string) => JSON.stringify([owner, id]);
        const personalById = new Map(
          personal.map((row) => [key(row.userId, row.entry.id), row.entry]),
        );
        const enabled = new Map(
          preferences.map((row) => [
            key(row.userId, row.entryId),
            row.reviewEnabled,
          ]),
        );
        const result = await userProgress.bulkWrite(
          rows.map((row) => {
            const entry =
              sharedById.get(row.entryId) ??
              personalById.get(key(row.userId, row.entryId));
            return {
              updateOne: {
                filter: {
                  userId: row.userId,
                  entryId: row.entryId,
                  version: row.version,
                },
                update: {
                  $set: {
                    queueSchema: 1 as const,
                    collectionId: entry?.collectionId ?? 'missing',
                    queueReady:
                      !!entry &&
                      entry.contentStatus === 'ready' &&
                      entry.examples.length > 0,
                    reviewEnabled:
                      enabled.get(key(row.userId, row.entryId)) !== false,
                  },
                },
              },
            };
          }),
          { session },
        );
        if (result.matchedCount !== rows.length)
          throw new Error('Progress changed during migration');
        return rows.length;
      }),
    );
    if (!count) return { updated };
    updated += count;
  }
}
