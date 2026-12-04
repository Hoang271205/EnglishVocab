import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { getUserSettings } from '../settings/service.js';
import { studySessions } from '../study/collections.js';

export const workspaceRouter = Router();
workspaceRouter.use(requireAuth);
workspaceRouter.get('/bootstrap', async (request, response) => {
  const userId = request.session.userId!;
  const [settings, active] = await Promise.all([
    getUserSettings(userId),
    studySessions.findOne<{
      _id: string;
      mode: 'learn' | 'review';
      index: number;
      phase: string;
      total: number;
    }>(
      { userId, active: true },
      {
        projection: {
          _id: 1,
          mode: 1,
          index: 1,
          phase: 1,
          total: { $size: '$items' },
        },
      },
    ),
  ]);
  const pending = active
    ? {
        id: active._id,
        index: active.index,
        phase: active.phase,
        total: active.total,
      }
    : null;
  response.setHeader('Cache-Control', 'private, no-store');
  response.json({
    settings,
    learn: active?.mode === 'learn' ? pending : null,
    review: active?.mode === 'review' ? pending : null,
  });
});
