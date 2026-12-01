import fp from 'fastify-plugin';
import type { ErrorCode, ErrorResponse } from '@revenue-os/shared';
import { AppError } from '../lib/errors.js';

const BY_STATUS: Record<number, ErrorCode> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

export default fp(async (app) => {
  app.setErrorHandler((err: Error & { statusCode?: number; details?: unknown }, req, reply) => {
    let status = 500;
    let code: ErrorCode = 'INTERNAL';
    let message = 'Internal server error';
    let details: unknown;

    if (err instanceof AppError) {
      status = err.statusCode;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      status = err.statusCode;
      code = BY_STATUS[status] ?? 'VALIDATION_ERROR';
      message = status === 400 ? 'Malformed request' : err.message;
    }

    if (status >= 500) req.log.error({ err }, 'unhandled error');
    const body: ErrorResponse = {
      error: { code, message, requestId: req.id, ...(details ? { details } : {}) },
    };
    return reply.code(status).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    const body: ErrorResponse = {
      error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id },
    };
    return reply.code(404).send(body);
  });
});
