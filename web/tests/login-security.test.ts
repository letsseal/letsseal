import test from "node:test";
import assert from "node:assert/strict";
import {
  admitPasswordLogin,
  withPasswordLoginCapacity,
  authenticatePasswordLogin,
  clearPasswordLoginFailures,
  loginAccountKey,
  loginBackoffMs,
  recordPasswordLoginFailure,
  shouldMonitorLoginFailures,
  type LoginSecurityDependencies,
} from "../lib/login-security.ts";

function fakeSecurity() {
  const counts = new Map<string, number>();
  const admissions: string[] = [];
  const delays: number[] = [];
  const warnings: string[] = [];
  const dependencies: LoginSecurityDependencies = {
    rateLimited: async (key) => {
      admissions.push(key);
      return false;
    },
    attemptCount: async (key) => counts.get(key) ?? 0,
    recordFailure: async (key) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    },
    clearAttempts: async (key) => {
      counts.delete(key);
    },
    delay: async (milliseconds) => {
      delays.push(milliseconds);
    },
    warn: (message) => warnings.push(message),
  };
  return { counts, admissions, delays, warnings, dependencies };
}

test("distributed account failures do not create a victim-controlled hard lock", async () => {
  const state = fakeSecurity();
  const email = "Victim@Example.test";

  for (let i = 0; i < 60; i++) {
    assert.equal(
      await admitPasswordLogin(`198.51.100.${i}`, state.dependencies),
      true,
    );
    await recordPasswordLoginFailure(email, state.dependencies);
  }

  assert.equal(await admitPasswordLogin("203.0.113.8", state.dependencies), true);
  assert.equal(state.counts.get(loginAccountKey(email)), 60);
  await clearPasswordLoginFailures(email, state.dependencies);
  assert.equal(state.counts.has(loginAccountKey(email)), false);
  assert.ok(state.delays.length > 0, "distributed failures receive backoff");
  assert.ok(state.warnings.some((message) => message.includes("count=50")));
});

test("admission combines source and global capacity limits", async () => {
  const state = fakeSecurity();
  state.dependencies.rateLimited = async (key) => {
    state.admissions.push(key);
    return key === "login:global";
  };
  assert.equal(await admitPasswordLogin("203.0.113.9", state.dependencies), false);
  assert.deepEqual(
    state.admissions,
    ["login:source:203.0.113.9", "login:global"],
  );
  assert.ok(state.warnings.some((message) => message.includes("global limit")));
});

test("account backoff is gradual and bounded", () => {
  assert.equal(loginBackoffMs(0), 0);
  assert.equal(loginBackoffMs(3), 0);
  assert.equal(loginBackoffMs(4), 100);
  assert.equal(loginBackoffMs(5), 200);
  assert.equal(loginBackoffMs(1000), 1_500);
  assert.equal(shouldMonitorLoginFailures(5), true);
  assert.equal(shouldMonitorLoginFailures(10), true);
  assert.equal(shouldMonitorLoginFailures(11), false);
  assert.equal(shouldMonitorLoginFailures(100), true);
});

test("account counters do not disclose raw email addresses", () => {
  const key = loginAccountKey("Person+private@Example.test");
  assert.match(key, /^login:account:[0-9a-f]{64}$/);
  assert.equal(key.includes("person"), false);
  assert.equal(
    key,
    loginAccountKey(" person+PRIVATE@example.test "),
    "normalised forms must share one defensive counter",
  );
});

test("blocked sources cannot exhaust the shared budget", async () => {
  const state = fakeSecurity();
  state.dependencies.rateLimited = async (key) => { state.admissions.push(key); return true; };
  assert.equal(await admitPasswordLogin("203.0.113.8", state.dependencies), false);
  assert.deepEqual(state.admissions, ["login:source:203.0.113.8"]);
});
test("password work bounds concurrency without a queue and releases on failure", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered = 0;
  const jobs = Array.from({ length: 4 }, () => withPasswordLoginCapacity(async () => { entered++; await held; return true; }));
  assert.equal(entered, 4);
  assert.equal(await withPasswordLoginCapacity(async () => { entered++; return true; }), null);
  assert.equal(entered, 4);
  release();
  assert.deepEqual(await Promise.all(jobs), [true, true, true, true]);
  await assert.rejects(withPasswordLoginCapacity(async () => { throw new Error("failed work"); }), /failed work/);
  assert.equal(await withPasswordLoginCapacity(async () => "reused"), "reused");
});

test("failure backoff releases capacity before waiting", async () => {
  const state = fakeSecurity();
  state.counts.set(loginAccountKey("victim@example.test"), 100);
  let delayed!: () => void;
  const enteredDelay = new Promise<void>((resolve) => { delayed = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  state.dependencies.delay = async () => { delayed(); await held; };
  const failure = authenticatePasswordLogin("victim@example.test", async () => null, state.dependencies);
  await enteredDelay;
  let entered = 0;
  const jobs = Array.from({ length: 4 }, () => withPasswordLoginCapacity(async () => { entered++; await held; return true; }));
  assert.equal(entered, 4);
  release();
  await Promise.all(jobs);
  assert.equal(await failure, null);
});
