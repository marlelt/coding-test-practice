export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_LOGIN_FAILURES = 5;
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60;

export type LoginLimit = {
  failedAttempts: number;
  windowStartedAt: Date;
  lockedUntil: Date | null;
};

export function isLocked(limit: LoginLimit, now: Date): boolean {
  return limit.lockedUntil !== null && now < limit.lockedUntil;
}

export function recordFailure(limit: LoginLimit, now: Date): LoginLimit {
  const expired = limit.lockedUntil !== null
    ? now >= limit.lockedUntil
    : now.getTime() >= limit.windowStartedAt.getTime() + LOGIN_WINDOW_MS;
  const failedAttempts = expired ? 1 : limit.failedAttempts + 1;
  return {
    failedAttempts,
    windowStartedAt: expired || limit.failedAttempts === 0 ? now : limit.windowStartedAt,
    lockedUntil: failedAttempts >= MAX_LOGIN_FAILURES
      ? new Date(now.getTime() + LOGIN_WINDOW_MS)
      : null,
  };
}

export function parseUserId(value: unknown): number | null {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}
