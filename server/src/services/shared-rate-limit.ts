import { createHash } from 'node:crypto';
import type { RequestHandler, Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { db } from '../database/mongo.js';
export const requestQuotas = db.collection<{
  _id: string;
  hits: number;
  expiresAt: Date;
}>('request_quotas');
export async function ensureQuotaIndexes() {
  await requestQuotas.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}
export async function consumeQuota(
  namespace: string,
  identity: string,
  windowMs: number,
  now = Date.now(),
) {
  const _id =
    namespace + ':' + createHash('sha256').update(identity).digest('hex');
  const expired = {
    $lte: [{ $ifNull: ['$expiresAt', new Date(0)] }, new Date(now)],
  };
  const row = await requestQuotas.findOneAndUpdate(
    { _id },
    [
      {
        $set: {
          hits: {
            $cond: [expired, 1, { $add: [{ $ifNull: ['$hits', 0] }, 1] }],
          },
          expiresAt: {
            $cond: [expired, new Date(now + windowMs), '$expiresAt'],
          },
        },
      },
    ],
    { upsert: true, returnDocument: 'after' },
  );
  return { id: _id, totalHits: row!.hits, resetTime: row!.expiresAt };
}
export async function refundQuota(id: string, resetTime: Date) {
  await requestQuotas.updateOne(
    { _id: id, expiresAt: resetTime, hits: { $gt: 0 } },
    { $inc: { hits: -1 } },
  );
}

// Tickets carry the reset time: an old successful login cannot decrement a newer
// window. Each middleware namespace is shared across all server instances.
export function sharedRateLimit(options: {
  namespace: string;
  windowMs: number;
  limit: number;
  skipSuccessfulRequests?: boolean;
  keyGenerator?: (request: Request, response: Response) => string;
  message: unknown;
}): RequestHandler {
  return async (request, response, next) => {
    try {
      const identity =
        options.keyGenerator?.(request, response) ??
        ipKeyGenerator(request.ip ?? 'unknown');
      const ticket = await consumeQuota(
        options.namespace,
        identity,
        options.windowMs,
      );
      response.setHeader('RateLimit-Limit', options.limit);
      response.setHeader(
        'RateLimit-Remaining',
        Math.max(0, options.limit - ticket.totalHits),
      );
      response.setHeader(
        'RateLimit-Reset',
        Math.max(
          0,
          Math.ceil((ticket.resetTime.getTime() - Date.now()) / 1000),
        ),
      );
      if (ticket.totalHits > options.limit) {
        response.setHeader(
          'Retry-After',
          Math.max(
            1,
            Math.ceil((ticket.resetTime.getTime() - Date.now()) / 1000),
          ),
        );
        response.status(429).json(options.message);
        return;
      }
      if (options.skipSuccessfulRequests)
        response.once('finish', () => {
          if (response.statusCode < 400)
            void refundQuota(ticket.id, ticket.resetTime).catch(() => {
              /* fail closed if storage is unavailable */
            });
        });
      next();
    } catch (error) {
      next(error);
    }
  };
}
