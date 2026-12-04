import { Router } from 'express';
import { sharedRateLimit } from '../../services/shared-rate-limit.js';
import { sharedExample, ExampleBusyError } from './shared-examples.js';
import { exampleSuggestionInput } from '../../../../src/dictionary/exampleSuggestion.js';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireJsonWrite } from '../../middleware/require-json-write.js';
import {
  authenticateExtension,
  ExtensionAccessError,
} from '../extension/access.js';
import { generateExample } from './generate-example.js';

export const dictionaryRouter = Router();
const limit = sharedRateLimit({
  namespace: 'dictionary-example',
  windowMs: 60_000,
  limit: 30,
  keyGenerator: (_request, response) => response.locals.exampleUserId as string,
  message: {
    error: { message: 'Bạn đã tra quá nhiều ví dụ. Hãy thử lại sau.' },
  },
});

dictionaryRouter.post(
  '/example',
  async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    const authorization = request.get('authorization');
    if (!authorization) {
      requireJsonWrite(request, response, () => {
        void Promise.resolve(
          requireAuth(request, response, () => {
            response.locals.exampleUserId = request.session.userId;
            next();
          }),
        ).catch(next);
      });
      return;
    }

    if (!request.is('application/json')) {
      response.status(415).json({ error: { message: 'Cần gửi JSON.' } });
      return;
    }
    try {
      const grant = await authenticateExtension(authorization);
      response.locals.exampleUserId = grant.userId;
      next();
    } catch (error) {
      if (!(error instanceof ExtensionAccessError)) throw error;
      response.status(401).json({
        error: { message: 'Hãy đăng nhập lại để nhận câu ví dụ.' },
      });
    }
  },
  limit,
  async (request, response) => {
    const input = exampleSuggestionInput.parse(request.body);
    if (!env.OPENAI_API_KEY) {
      response.json({ sentence: null });
      return;
    }
    try {
      const sentence = await sharedExample(input, env.EXAMPLE_AI_MODEL, () =>
        generateExample(input, {
          key: env.OPENAI_API_KEY,
          model: env.EXAMPLE_AI_MODEL,
        }),
      );
      response.json({ sentence });
    } catch (error) {
      response.status(error instanceof ExampleBusyError ? 503 : 502).json({
        error: { message: 'Chưa lấy được câu ví dụ. Hãy thử lại sau.' },
      });
    }
  },
);
