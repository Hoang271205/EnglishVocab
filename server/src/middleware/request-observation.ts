import { AsyncLocalStorage } from 'node:async_hooks';
import { requestTiming, withRequestTiming } from '../observability/timing.js';
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export interface RequestMetric {
  event: 'api_request';
  requestId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  outcome: 'finished' | 'aborted';
  timing?: ReturnType<typeof requestTiming>;
}
// Keep bodies, query strings, account IDs, cookies and error messages out of logs.
export function observeRequests(
  record: (metric: RequestMetric) => void = (metric) =>
    console.log(JSON.stringify(metric)),
): RequestHandler {
  return (request, response, next) => {
    withRequestTiming(() => {
      const started = performance.now();
      const requestId = randomUUID();
      response.setHeader('X-Request-ID', requestId);
      response.locals.requestId = requestId;
      const json = response.json;
      response.json = function (body) {
        const timing = requestTiming();
        if (timing && !response.headersSent) {
          response.setHeader(
            'Server-Timing',
            Object.entries(timing.stages)
              .map(([name, ms]) => `${name};dur=${ms}`)
              .join(', ') || 'app;dur=0',
          );
        }
        return json.call(this, body);
      };
      const getTiming = AsyncLocalStorage.bind(requestTiming);
      let recorded = false;
      function finish(outcome: RequestMetric['outcome']) {
        if (recorded) return;
        recorded = true;
        const route: unknown = request.route?.path;
        record({
          event: 'api_request',
          requestId,
          method: request.method,
          route:
            typeof route === 'string'
              ? `${request.baseUrl}${route}`
              : '/unmatched',
          status: response.statusCode,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          outcome,
          timing: getTiming(),
        });
      }
      response.once('finish', () => finish('finished'));
      response.once('close', () => finish('aborted'));
      next();
    });
  };
}
