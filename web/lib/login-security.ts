import { createHash } from "node:crypto";
import {
  attemptCountAsync,
  clearAttemptsAsync,
  rateLimitedAsync,
  recordFailureAsync,
} from "./ratelimit";

const LOGIN_WINDOW_MS = 15 * 60_000;
const ACCOUNT_FAILURE_WINDOW_MS = 60 * 60_000;
const SOURCE_ATTEMPTS = 20;
const GLOBAL_ATTEMPTS = 5_000;
const MAX_BACKOFF_MS = 1_500;

export type LoginSecurityDependencies = {
  rateLimited: typeof rateLimitedAsync;
  attemptCount: typeof attemptCountAsync;
  recordFailure: typeof recordFailureAsync;
  clearAttempts: typeof clearAttemptsAsync;
  delay: (milliseconds: number) => Promise<void>;
  warn: (message: string) => void;
};

const warningTimes = new Map<string, number>();

function warnAtMostOnce(key: string, message: string): void {
  const now = Date.now();
  const previous = warningTimes.get(key) ?? 0;
  if (now - previous < 60_000) return;
  warningTimes.set(key, now);
  if (warningTimes.size > 1_000) {
    for (const [candidate, time] of warningTimes) {
      if (now - time >= 60_000) warningTimes.delete(candidate);
    }
  }
  console.warn(message);
}

const defaults: LoginSecurityDependencies = {
  rateLimited: rateLimitedAsync,
  attemptCount: attemptCountAsync,
  recordFailure: recordFailureAsync,
  clearAttempts: clearAttemptsAsync,
  delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  warn: (message) => warnAtMostOnce(message.split(" ", 3).join(" "), message),
};

export function loginAccountKey(email: string): string {
  const digest = createHash("sha256")
    .update(email.trim().toLowerCase(), "utf8")
    .digest("hex");
  return `login:account:${digest}`;
}

export function loginBackoffMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= 3) return 0;
  return Math.min(100 * 2 ** Math.min(Math.floor(failures) - 4, 8), MAX_BACKOFF_MS);
}

export function shouldMonitorLoginFailures(failures: number): boolean {
  return failures === 5 || failures === 10 || failures === 25
    || (failures >= 50 && failures % 50 === 0);
}

export async function admitPasswordLogin(
  ip: string,
  dependencies: LoginSecurityDependencies = defaults,
): Promise<boolean> {
  if (await dependencies.rateLimited(`login:source:${ip}`, SOURCE_ATTEMPTS, LOGIN_WINDOW_MS)) {
    dependencies.warn("[security] password login source limit reached");
    return false;
  }
  if (await dependencies.rateLimited("login:global", GLOBAL_ATTEMPTS, LOGIN_WINDOW_MS)) {
    dependencies.warn("[security] password login global limit reached");
    return false;
  }
  return true;
}

export async function recordPasswordLoginFailure(
  email: string,
  dependencies: LoginSecurityDependencies = defaults,
): Promise<number> {
  const key = loginAccountKey(email);
  await dependencies.recordFailure(key, ACCOUNT_FAILURE_WINDOW_MS);
  const failures = await dependencies.attemptCount(key);
  if (shouldMonitorLoginFailures(failures)) {
    dependencies.warn(
      `[security] repeated password failures account=${key.slice(-12)} count=${failures}`,
    );
  }
  const backoff = loginBackoffMs(failures);
  if (backoff > 0) await dependencies.delay(backoff);
  return failures;
}

export async function clearPasswordLoginFailures(
  email: string,
  dependencies: LoginSecurityDependencies = defaults,
): Promise<void> {
  await dependencies.clearAttempts(loginAccountKey(email));
}

const MAX_ACTIVE_PASSWORD_LOGINS = 4;
let activePasswordLogins = 0;

export async function withPasswordLoginCapacity<T>(work: () => Promise<T>): Promise<T | null> {
  if (activePasswordLogins >= MAX_ACTIVE_PASSWORD_LOGINS) return null;
  activePasswordLogins++;
  try {
    return await work();
  } finally {
    activePasswordLogins--;
  }
}

export async function authenticatePasswordLogin<T>(
  email: string,
  work: () => Promise<T | null>,
  dependencies: LoginSecurityDependencies = defaults,
): Promise<T | null> {
  const result = await withPasswordLoginCapacity(async () => ({ user: await work() }));
  if (!result) return null;
  if (result.user === null) await recordPasswordLoginFailure(email, dependencies);
  else await clearPasswordLoginFailures(email, dependencies);
  return result.user;
}
