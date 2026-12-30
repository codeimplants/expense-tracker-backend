export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}
export const notFound = (what = 'That') => new ApiError(404, 'not_found', `${what} was not found, or you do not have access.`);
export const stale = (current: unknown) => new ApiError(409, 'stale_version', 'Someone else changed this after you opened it.', { current });
export const invalid = (message: string, code = 'invalid') => new ApiError(422, code, message);
export const idTaken = (what = 'That ID') => new ApiError(409, 'id_taken', `${what} is already in use.`);
export const tooMany = (seconds: number, message?: string) =>
  new ApiError(429, 'too_many', message ?? `Too many tries. Wait ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`} and try again.`, { retryAfterSeconds: seconds });
