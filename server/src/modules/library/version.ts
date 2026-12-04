import type { Entry } from '../../../../src/domain/types.js';
import { userProgress } from '../progress/collections.js';
import type { ClientSession } from 'mongodb';
import { db } from '../../database/mongo.js';
export const libraryVersions = db.collection<{ _id: string; version: number }>(
  'library_versions',
);
export async function ensureLibraryVersion() {
  await libraryVersions.updateOne(
    { _id: 'catalogue' },
    { $setOnInsert: { version: 0 } },
    { upsert: true },
  );
}
// All supported catalogue writers are insert-only and bump this in their transaction.
export async function bumpLibraryVersion(session: ClientSession) {
  await libraryVersions.updateOne(
    { _id: 'catalogue' },
    { $inc: { version: 1 } },
    { session, upsert: true },
  );
}

export async function refreshPublishedProgress(
  entries: Entry[],
  session: ClientSession,
) {
  for (const collectionId of ['ielts', 'daily', 'idioms'] as const) {
    for (const queueReady of [false, true]) {
      const ids = entries
        .filter(
          (entry) =>
            entry.collectionId === collectionId &&
            (entry.contentStatus === 'ready' && entry.examples.length > 0) ===
              queueReady,
        )
        .map((entry) => entry.id);
      if (ids.length)
        await userProgress.updateMany(
          { entryId: { $in: ids } },
          { $set: { collectionId, queueReady } },
          { session },
        );
    }
  }
}
