import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { connectMongo, closeMongo } from '../database/mongo.js';
import {
  ensureProgressIndexes,
  userProgress,
} from '../modules/progress/collections.js';
import { backfillQueueState } from '../modules/progress/queue-state.js';

async function authoritativeDigest() {
  const hash = createHash('sha256');
  const rows = userProgress
    .find(
      {},
      {
        projection: {
          _id: 0,
          queueSchema: 0,
          queueReady: 0,
          collectionId: 0,
          reviewEnabled: 0,
        },
      },
    )
    .sort({ userId: 1, entryId: 1 })
    .batchSize(500);
  for await (const row of rows) hash.update(JSON.stringify(row) + '\n');
  return hash.digest('hex');
}
try {
  await connectMongo();
  await ensureProgressIndexes();
  const before = await authoritativeDigest();
  if (process.argv.includes('--refresh'))
    await userProgress.updateMany({}, { $unset: { queueSchema: '' } });
  const migration = await backfillQueueState();
  const after = await authoritativeDigest();
  const report = {
    recordedAt: new Date().toISOString(),
    ...migration,
    progressRows: await userProgress.countDocuments(),
    unmigratedRows: await userProgress.countDocuments({
      queueSchema: { $ne: 1 },
    }),
    authoritativeDigestBefore: before,
    authoritativeDigestAfter: after,
    observedAuthoritativeFieldsUnchanged: before === after,
    indexes: (await userProgress.indexes()).map((index) => ({
      name: index.name,
      key: index.key,
    })),
  };
  await mkdir('.browser-check', { recursive: true });
  await writeFile(
    '.browser-check/progress-queue-migration.json',
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(report));
} finally {
  await closeMongo();
}
