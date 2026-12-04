import { libraryVersions } from '../library/version.js';
import { MongoServerError } from 'mongodb';
import { entrySchema } from '../../../../src/content/schema.js';
import { ServiceError } from '../../../../src/domain/types.js';
import { client } from '../../database/mongo.js';
import { sharedEntries } from '../library/collections.js';
import { personalEntries } from '../personal/collections.js';
import { snapshotCounters } from './snapshot-counter.js';

let catalogueCache:
  | {
      version: number;
      expiresAt: number;
      encoded: string[];
      ids: string[];
      bytes: number;
    }
  | undefined;

// Protocol 1 remains compatible with installed extensions. Iterate/validate and
// encode each entry once; never clone a complete Zod snapshot or stringify it twice.
export async function exportExtensionSnapshot(userId: string) {
  const id = `extension:${userId}`;
  const legacy = await snapshotCounters.findOne({ _id: 'extension' });
  if (!legacy)
    throw new ServiceError('storage', 'Bộ đếm snapshot chưa được khởi tạo.');
  try {
    await snapshotCounters.updateOne(
      { _id: id },
      { $setOnInsert: { version: legacy.version } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000)
      throw error;
  }
  return client.withSession((session) =>
    session.withTransaction(
      async () => {
        const counter = await snapshotCounters.findOne(
          { _id: id },
          { session },
        );
        if (!counter)
          throw new ServiceError('storage', 'Snapshot counter unavailable');
        const version = Math.max(
          Date.now(),
          (counter?.version ?? legacy.version) + 1,
          legacy.version + 1,
        );
        if (!Number.isSafeInteger(version))
          throw new ServiceError('storage', 'Phiên bản snapshot không hợp lệ.');
        const prefix = `{"protocol":1,"version":${version},"entries":[`;
        const encoded: string[] = [];
        const ids = new Set<string>();
        let bytes = Buffer.byteLength(prefix + ']}'),
          sharedCount = 0,
          personalCount = 0;
        const append = (value: unknown) => {
          if (encoded.length >= 20000)
            throw new ServiceError(
              'validation',
              'Thư viện vượt giới hạn 20.000 mục của extension.',
            );
          const parsed = entrySchema.safeParse(value);
          if (!parsed.success || ids.has(parsed.data.id))
            throw new ServiceError(
              'storage',
              'Dữ liệu thư viện chưa hợp lệ để đồng bộ.',
            );
          ids.add(parsed.data.id);
          const json = JSON.stringify(parsed.data);
          bytes += Buffer.byteLength(json) + Number(encoded.length > 0);
          if (bytes > 8000000)
            throw new ServiceError(
              'validation',
              'Snapshot vượt giới hạn 8 MB của extension.',
            );
          encoded.push(json);
        };
        const catalogue = await libraryVersions.findOne(
          { _id: 'catalogue' },
          { session },
        );
        const cached =
          catalogue &&
          catalogueCache?.version === catalogue.version &&
          catalogueCache.expiresAt > Date.now()
            ? catalogueCache
            : undefined;
        if (cached) {
          encoded.push(...cached.encoded);
          for (const entryId of cached.ids) ids.add(entryId);
          bytes += cached.bytes;
          sharedCount = cached.encoded.length;
        } else {
          const shared = sharedEntries
            .find(
              {
                collectionId: { $in: ['ielts', 'daily', 'idioms'] },
                contentStatus: 'ready',
              },
              { session, projection: { _id: 0 } },
            )
            .sort({ id: 1 })
            .batchSize(100);
          try {
            for await (const entry of shared) {
              append(entry);
              sharedCount++;
            }
          } finally {
            await shared.close();
          }
          if (catalogue)
            catalogueCache = {
              version: catalogue.version,
              expiresAt: Date.now() + 30000,
              encoded: encoded.slice(),
              ids: [...ids],
              bytes: bytes - Buffer.byteLength(prefix + ']}'),
            };
        }
        if (bytes > 8000000)
          throw new ServiceError(
            'validation',
            'Snapshot vượt giới hạn 8 MB của extension.',
          );
        const personal = personalEntries
          .find({ userId }, { session, projection: { entry: 1 } })
          .sort({ 'entry.id': 1 })
          .batchSize(100);
        try {
          for await (const row of personal) {
            append(row.entry);
            personalCount++;
          }
        } finally {
          await personal.close();
        }
        const updated = await snapshotCounters.updateOne(
          { _id: id, version: counter.version },
          { $set: { version } },
          { session },
        );
        if (updated.matchedCount !== 1)
          throw new ServiceError(
            'conflict',
            'Snapshot vừa thay đổi. Hãy thử lại.',
          );
        const summary = {
          sharedEntries: sharedCount,
          personalEntries: personalCount,
          totalEntries: encoded.length,
          bytes,
        };
        const json = `{"ownerId":${JSON.stringify(userId)},"snapshot":${prefix}${encoded.join(',')}]},"summary":${JSON.stringify(summary)}}`;
        return { json, summary, version };
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    ),
  );
}
