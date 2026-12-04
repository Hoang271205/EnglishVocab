import type { Progress } from '../../../../src/domain/types.js';
import { db } from '../../database/mongo.js';

export interface UserProgress extends Progress {
  userId: string;
  queueSchema?: 1;
  collectionId?: string;
  queueReady?: boolean;
  reviewEnabled?: boolean;
}

export interface ReviewPreference {
  _id: string;
  userId: string;
  entryId: string;
  reviewEnabled: boolean;
  updatedAt: number;
}

export const userProgress = db.collection<UserProgress>('user_progress');

export const reviewPreferences =
  db.collection<ReviewPreference>('review_preferences');

export async function ensureProgressIndexes() {
  await userProgress.createIndex(
    { userId: 1, queueSchema: 1 },
    { name: 'progress_queue_schema' },
  );
  await userProgress.createIndex(
    { userId: 1, reviewEnabled: 1, nextReviewAt: 1, entryId: 1, queueReady: 1 },
    { name: 'progress_enabled_due' },
  );
  await userProgress.createIndex(
    {
      userId: 1,
      reviewEnabled: 1,
      collectionId: 1,
      nextReviewAt: 1,
      entryId: 1,
      queueReady: 1,
    },
    { name: 'progress_collection_due' },
  );
  await userProgress.createIndex(
    { userId: 1, level: 1 },
    { name: 'progress_levels' },
  );
  await userProgress.createIndex({ userId: 1, entryId: 1 }, { unique: true });

  await userProgress.createIndex({
    userId: 1,
    nextReviewAt: 1,
  });

  await userProgress.createIndex({ userId: 1, nextReviewAt: 1, entryId: 1 });

  await reviewPreferences.createIndex({
    userId: 1,
    reviewEnabled: 1,
    entryId: 1,
  });

  await reviewPreferences.createIndex(
    { userId: 1, entryId: 1 },
    { unique: true },
  );
}
