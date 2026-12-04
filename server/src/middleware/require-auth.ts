import { timeStage } from '../observability/timing.js';
import type { RequestHandler } from 'express';
import { users } from '../modules/auth/users.js';

export const requireAuth: RequestHandler = async (request, response, next) => {
  const userId = request.session.userId;

  const user = userId
    ? await timeStage('auth_user', () =>
        users.findOne(
          { _id: userId, active: true },
          { projection: { _id: 1, authVersion: 1 } },
        ),
      )
    : null;

  if (!user || (request.session.authVersion ?? 0) !== (user.authVersion ?? 0)) {
    response.status(401).json({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Bạn cần đăng nhập.',
      },
    });
    return;
  }

  next();
};
