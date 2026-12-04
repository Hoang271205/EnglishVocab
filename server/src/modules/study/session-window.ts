import type { Document } from 'mongodb';
import type { LearnSession, StudySession } from './collections.js';

// Reads retain current + next item, so advancing needs no follow-up session read.
// Offset/count are transient projection fields, never persisted in session documents.
export type SessionWindow<T extends StudySession> = T & {
  itemOffset?: number;
  itemCount?: number;
  skippedCount?: number;
};

export function sessionProjection(mode: StudySession['mode']): Document {
  return {
    _id: 1,
    userId: 1,
    mode: 1,
    topicId: 1,
    active: 1,
    version: 1,
    index: 1,
    phase: 1,
    paused: 1,
    draftAnswer: 1,
    createdAt: 1,
    feedback: 1,
    endedEarly: 1,
    reviewedCount: 1,
    remainingCount: 1,
    items: { $slice: ['$items', '$index', 2] },
    itemOffset: '$index',
    itemCount: { $size: '$items' },
    ...(mode === 'learn'
      ? {
          skippedCount: {
            $size: {
              $filter: {
                input: '$items',
                as: 'item',
                cond: { $eq: ['$$item.skipped', true] },
              },
            },
          },
        }
      : {}),
  };
}

export function sessionItem<T extends StudySession>(
  session: SessionWindow<T>,
): T['items'][number] | undefined {
  return session.items[session.index - (session.itemOffset ?? 0)];
}

export function sessionTotal<T extends StudySession>(
  session: SessionWindow<T>,
) {
  return session.itemCount ?? session.items.length;
}

export function sessionSkipped(session: SessionWindow<LearnSession>) {
  return (
    session.skippedCount ?? session.items.filter((item) => item.skipped).length
  );
}
