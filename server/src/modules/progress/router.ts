import { progressSummary } from './summary.js';
import { Router } from 'express';
import { z } from 'zod';
import { ServiceError } from '../../../../src/domain/types.js';
import { client } from '../../database/mongo.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireJsonWrite } from '../../middleware/require-json-write.js';
import { resolveReadyEntries } from '../entries/service.js';
import { reviewPreferences, userProgress } from './collections.js';

export const progressRouter = Router();

progressRouter.use(requireAuth);

progressRouter.use((_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  next();
});

const entryIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);

const reviewPreferenceSchema = z
  .object({
    reviewEnabled: z.boolean(),
  })
  .strict();

// Tiến độ của tài khoản đang đăng nhập.
progressRouter.get('/', async (request, response) => {
  const userId = request.session.userId!;

  const [progress, preferences] = await Promise.all([
    userProgress
      .find(
        { userId },
        {
          projection: {
            _id: 0,
            userId: 0,
            queueSchema: 0,
            collectionId: 0,
            queueReady: 0,
          },
        },
      )
      .sort({ learnedAt: -1, entryId: 1 })
      .toArray(),

    reviewPreferences
      .find(
        { userId },
        {
          projection: {
            _id: 0,
            userId: 0,
            queueSchema: 0,
            collectionId: 0,
            queueReady: 0,
          },
        },
      )
      .toArray(),
  ]);

  const preferenceByEntryId = new Map(
    preferences.map((item) => [item.entryId, item.reviewEnabled]),
  );

  response.json({
    progress: progress.map((item) => ({
      ...item,
      reviewEnabled: preferenceByEntryId.get(item.entryId) ?? true,
    })),
  });
});

// Thống kê cho trang Ôn tập.
progressRouter.get('/summary', async (request, response) => {
  response.json({
    summary: await progressSummary(request.session.userId!, Date.now()),
  });
});

// Bật/tắt ôn tập, không thay đổi level hoặc lịch ôn.
progressRouter.patch(
  '/:entryId/review-preference',
  requireJsonWrite,
  async (request, response) => {
    const parsedId = entryIdSchema.safeParse(request.params.entryId);

    const parsedBody = reviewPreferenceSchema.safeParse(request.body);

    if (!parsedId.success || !parsedBody.success) {
      response.status(400).json({
        error: {
          code: 'INVALID_INPUT',
          message: 'Thông tin bật/tắt ôn tập không hợp lệ.',
        },
      });
      return;
    }

    const userId = request.session.userId!;

    const preference = await client.withSession(async (mongoSession) =>
      mongoSession.withTransaction(async () => {
        const entries = await resolveReadyEntries(
          userId,
          [parsedId.data],
          mongoSession,
        );

        if (!entries.length) {
          throw new ServiceError(
            'not-found',
            'Không tìm thấy từ đủ điều kiện ôn tập.',
          );
        }

        const value = {
          userId,
          entryId: parsedId.data,
          reviewEnabled: parsedBody.data.reviewEnabled,
          updatedAt: Date.now(),
        };

        await reviewPreferences.updateOne(
          {
            _id: JSON.stringify([userId, parsedId.data]),
          },
          { $set: value },
          {
            upsert: true,
            session: mongoSession,
          },
        );

        await userProgress.updateOne(
          { userId, entryId: value.entryId },
          {
            $set: {
              queueSchema: 1,
              reviewEnabled: value.reviewEnabled,
              collectionId: entries[0]!.collectionId,
              queueReady: entries[0]!.examples.length > 0,
            },
          },
          { session: mongoSession },
        );
        return {
          entryId: value.entryId,
          reviewEnabled: value.reviewEnabled,
          updatedAt: value.updatedAt,
        };
      }),
    );

    response.json({ preference });
  },
);
