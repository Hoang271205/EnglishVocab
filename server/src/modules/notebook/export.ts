import { once } from 'node:events';
import type { Response } from 'express';
import type { Document } from 'mongodb';
import { sharedEntries } from '../library/collections.js';
import { personalEntries } from '../personal/collections.js';
import { userProgress, reviewPreferences } from '../progress/collections.js';
import { importReceipts } from '../transfers/collections.js';
import { getUserSettings } from '../settings/service.js';

// Keep joins in Mongo and hydrate at most a cursor batch, rather than retaining
// every progress/preference/full entry in the server process during export.
export async function* accountExportRows(userId: string) {
  const enrich: Document[] = [
    {
      $lookup: {
        from: userProgress.collectionName,
        localField: 'entry.id',
        foreignField: 'entryId',
        pipeline: [
          { $match: { userId } },
          {
            $project: {
              _id: 0,
              userId: 0,
              queueSchema: 0,
              collectionId: 0,
              queueReady: 0,
              reviewEnabled: 0,
            },
          },
        ],
        as: 'progress',
      },
    },
    {
      $lookup: {
        from: reviewPreferences.collectionName,
        localField: 'entry.id',
        foreignField: 'entryId',
        pipeline: [
          { $match: { userId } },
          { $project: { _id: 0, reviewEnabled: 1 } },
        ],
        as: 'preference',
      },
    },
    {
      $lookup: {
        from: importReceipts.collectionName,
        localField: 'entry.id',
        foreignField: 'entryId',
        pipeline: [
          { $match: { userId, deleted: false } },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: 'capture',
      },
    },
    {
      $project: {
        _id: 0,
        entry: 1,
        progress: { $ifNull: [{ $arrayElemAt: ['$progress', 0] }, null] },
        reviewEnabled: {
          $ifNull: [{ $arrayElemAt: ['$preference.reviewEnabled', 0] }, true],
        },
        saved: { $gt: [{ $size: '$capture' }, 0] },
      },
    },
    { $unset: 'entry._id' },
  ];
  const shared = userProgress.aggregate(
    [
      { $match: { userId } },
      { $project: { _id: 0, entryId: 1 } },
      {
        $unionWith: {
          coll: importReceipts.collectionName,
          pipeline: [
            { $match: { userId, deleted: false } },
            { $project: { _id: 0, entryId: 1 } },
          ],
        },
      },
      { $group: { _id: '$entryId' } },
      { $sort: { _id: 1 } },
      {
        $lookup: {
          from: sharedEntries.collectionName,
          localField: '_id',
          foreignField: '_id',
          as: 'entry',
        },
      },
      { $unwind: '$entry' },
      ...enrich,
    ],
    { batchSize: 100, allowDiskUse: true },
  );
  try {
    for await (const row of shared) yield row;
  } finally {
    await shared.close();
  }
  const personal = personalEntries.aggregate(
    [
      { $match: { userId } },
      { $sort: { createdAt: -1 } },
      { $project: { _id: 0, entry: 1 } },
      ...enrich,
    ],
    { batchSize: 100, allowDiskUse: true },
  );
  try {
    for await (const row of personal) yield row;
  } finally {
    await personal.close();
  }
}

export async function streamAccountExport(userId: string, response: Response) {
  const settings = await getUserSettings(userId);
  const abort = new AbortController();
  const close = () => abort.abort();
  response.once('close', close);
  const write = async (text: string) => {
    abort.signal.throwIfAborted();
    if (!response.write(text))
      await once(response, 'drain', { signal: abort.signal });
  };
  response.type('application/json');
  try {
    await write(
      `{"format":"englishvocab-account-export","version":1,"exportedAt":${Date.now()},"rows":[`,
    );
    let comma = '';
    for await (const row of accountExportRows(userId)) {
      await write(comma + JSON.stringify(row));
      comma = ',';
    }
    await write(`],"settings":${JSON.stringify(settings)}}`);
    response.end();
  } catch (error) {
    if (!response.destroyed)
      response.destroy(error instanceof Error ? error : undefined);
  } finally {
    response.removeListener('close', close);
  }
}
