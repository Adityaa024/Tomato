export interface ErrorPayload {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    request_id: string;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  badRequest: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(400, code, message, details),
  unauthorized: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(401, code, message, details),
  forbidden: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(403, code, message, details),
  notFound: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(404, code, message, details),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(409, code, message, details),
  unprocessable: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(422, code, message, details),
  tooManyRequests: (message: string, details?: Record<string, unknown>) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details),
  serviceUnavailable: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(503, code, message, details),
};

export function formatErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): ErrorPayload {
  return {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
      request_id: requestId,
    },
  };
}
