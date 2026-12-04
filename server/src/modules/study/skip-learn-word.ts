import {
  sessionItem,
  sessionTotal,
  sessionProjection,
} from './session-window.js';
import type { SessionWindow } from './session-window.js';
import { sessionSkipped } from './session-window.js';
import type { LearnSession } from './collections.js';
import { client } from '../../database/mongo.js';
import { ServiceError } from '../../../../src/domain/types.js';
import { userProgress } from '../progress/collections.js';
import { studySessions } from './collections.js';
import { recordTopicPosition } from './topic-learning.js';

export async function skipLearnWord(
  userId: string,
  sessionId: string,
  version: number,
) {
  return client.withSession((mongoSession) =>
    mongoSession.withTransaction(async () => {
      const session = await studySessions.findOne<SessionWindow<LearnSession>>(
        { _id: sessionId, userId, mode: 'learn' },
        { session: mongoSession, projection: sessionProjection('learn') },
      );
      if (!session || session.mode !== 'learn') {
        throw new ServiceError('not-found', 'Không tìm thấy phiên học.');
      }

      const item = sessionItem(session);
      if (
        !item ||
        !session.active ||
        session.paused ||
        session.version !== version ||
        session.phase === 'complete'
      ) {
        throw new ServiceError('conflict', 'Phiên đã thay đổi. Hãy tải lại.');
      }

      const progress = await userProgress.findOne(
        { userId, entryId: item.entry.id },
        { session: mongoSession },
      );
      if (progress) {
        throw new ServiceError(
          'conflict',
          'Từ này đã có tiến độ học. Hãy tải lại.',
        );
      }

      await recordTopicPosition(session, item.entry.id, mongoSession);
      const skippedIndex = session.index;
      session.skippedCount = sessionSkipped(session) + 1;
      item.skipped = true;
      session.index += 1;
      session.version += 1;
      session.draftAnswer = '';
      session.active = session.index < sessionTotal(session);
      session.phase = session.active ? 'front' : 'complete';

      const updated = await studySessions.updateOne(
        { _id: sessionId, userId, version, active: true },
        {
          $set: {
            [`items.${skippedIndex}.skipped`]: true,
            index: session.index,
            version: session.version,
            draftAnswer: '',
            active: session.active,
            phase: session.phase,
          },
        },
        { session: mongoSession },
      );
      if (updated.matchedCount !== 1) {
        throw new ServiceError('conflict', 'Phiên vừa thay đổi ở tab khác.');
      }

      // Skipping only advances this learning session and its topic cursor.
      return session;
    }),
  );
}
