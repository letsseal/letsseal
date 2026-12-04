import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server";

const state = { calls: [] as { name: string; args: unknown[] }[], failure: null as Error | null, missing: false };
(globalThis as unknown as { logRouteFixture: typeof state }).logRouteFixture = state;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/translog" && /\/app\/api\/log\//.test(context.parentURL ?? "")) {
      const code = `
        function invoke(name, args, value) {
          const s = globalThis.logRouteFixture;
          s.calls.push({name, args});
          if (s.failure) throw s.failure;
          return s.missing ? null : value;
        }
        export async function getSignedTreeHead(...args) { return invoke('sth', args, {treeSize:2, rootHash:'root', signature:'signature'}); }
        export async function getInclusionProof(...args) { return invoke('proof', args, {leafHash:'leaf', treeSize:2, proof:['node']}); }
        export async function getConsistencyProof(...args) { return invoke('consistency', args, ['consistency']); }
      `;
      return { url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const saved = { ...process.env };
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
process.env.TRUSTED_PROXY = "xrealip";
const routes = {
  sth: await import("../app/api/log/sth/route.ts"),
  proof: await import("../app/api/log/proof/route.ts"),
  consistency: await import("../app/api/log/consistency/route.ts"),
};
type Route = keyof typeof routes;
const names = Object.keys(routes) as Route[];
const limits = { sth: 120, proof: 120, consistency: 60 };
const query = { sth: "", proof: `?sha256=${"a".repeat(64)}&treeSize=2`, consistency: "?first=1&second=2" };
let client = 0;
function address() { return `192.0.2.${++client}`; }
function request(name: Route, ip: string, suffix = query[name], extra: Record<string, string> = {}) {
  return new NextRequest(`https://letsseal.org/api/log/${name}${suffix}`, { headers: { "x-real-ip": ip, ...extra } });
}
after(() => {
  hook.deregister();
  for (const name of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "TRUSTED_PROXY"]) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});
for (const name of names) {
  test(`${name}: exact allowance, then refusal before expensive work`, async () => {
    const ip = address(), start = state.calls.length;
    for (let i = 0; i < limits[name]; i++) {
      const response = await routes[name].GET(request(name, ip));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=10");
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
    }
    assert.equal(state.calls.length - start, limits[name]);
    const limited = await routes[name].GET(request(name, ip));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("cache-control"), "no-store");
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal(limited.headers.get("access-control-allow-origin"), "*");
    assert.equal(typeof (await limited.json()).error, "string");
    assert.equal(state.calls.length - start, limits[name]);
    assert.equal((await routes[name].GET(request(name, address()))).status, 200);
    const before = state.calls.length;
    assert.equal(routes[name].OPTIONS().status, 204);
    assert.equal(routes[name].OPTIONS().headers.get("access-control-allow-origin"), "*");
    assert.equal(state.calls.length, before);
  });
  test(`${name}: preflight does not consume allowance`, async () => {
    const ip = address();
    for (let i = 0; i < limits[name]; i++) {
      assert.equal(routes[name].OPTIONS().status, 204);
      assert.equal((await routes[name].GET(request(name, ip))).status, 200);
    }
    assert.equal((await routes[name].GET(request(name, ip))).status, 429);
  });
  test(`${name}: allowance resets after the existing window`, async (t) => {
    const ip = address(), now = Date.now();
    const clock = t.mock.method(Date, "now", () => now);
    for (let i = 0; i <= limits[name]; i++) await routes[name].GET(request(name, ip));
    assert.equal((await routes[name].GET(request(name, ip))).status, 429);
    clock.mock.mockImplementation(() => now + 60_001);
    assert.equal((await routes[name].GET(request(name, ip))).status, 200);
  });
}
test("endpoint buckets and trusted client identities are independent", async () => {
  const ip = address();
  for (let i = 0; i < limits.consistency; i++) await routes.consistency.GET(request("consistency", ip));
  assert.equal((await routes.consistency.GET(request("consistency", ip, query.consistency, {
    "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": "198.51.100.10",
  }))).status, 429);
  assert.equal((await routes.sth.GET(request("sth", ip))).status, 200);
  assert.equal((await routes.proof.GET(request("proof", ip))).status, 200);
});
test("equivalent IPv6 spellings share a canonical allowance", async () => {
  for (let i = 0; i < limits.consistency; i++) await routes.consistency.GET(request("consistency", "2001:0db8:0000:0000:0000:0000:0000:0001"));
  assert.equal((await routes.consistency.GET(request("consistency", "2001:db8::1"))).status, 429);
});
test("missing and malformed trusted headers share the fallback bucket", async () => {
  for (let i = 0; i < limits.consistency; i++) await routes.consistency.GET(request("consistency", "invalid"));
  assert.equal((await routes.consistency.GET(request("consistency", ""))).status, 429);
});
test("existing payloads and proof query arguments are preserved", async () => {
  assert.deepEqual(await (await routes.sth.GET(request("sth", address()))).json(), { treeSize:2, rootHash:"root", signature:"signature" });
  assert.deepEqual(await (await routes.proof.GET(request("proof", address()))).json(), { leafHash:"leaf", treeSize:2, proof:["node"] });
  assert.deepEqual(state.calls.at(-1), { name:"proof", args:[{sha256:"a".repeat(64), leafHash:undefined, treeSize:2}] });
  await routes.proof.GET(request("proof", address(), `?leaf=${"b".repeat(64)}`));
  assert.deepEqual(state.calls.at(-1), { name:"proof", args:[{sha256:undefined, leafHash:"b".repeat(64), treeSize:undefined}] });
  assert.deepEqual(await (await routes.consistency.GET(request("consistency", address()))).json(), { first:1, second:2, proof:["consistency"] });
  assert.deepEqual(state.calls.at(-1), { name:"consistency", args:[1,2] });
});
test("invalid queries, missing proofs and backend errors retain responses", async () => {
  const before = state.calls.length;
  assert.equal((await routes.proof.GET(request("proof", address(), ""))).status, 400);
  assert.equal((await routes.consistency.GET(request("consistency", address(), "?first=2&second=1"))).status, 400);
  assert.equal(state.calls.length, before);
  try {
    state.missing = true;
    assert.equal((await routes.proof.GET(request("proof", address()))).status, 404);
    state.missing = false;
    state.failure = new RangeError("fixture range");
    assert.equal((await routes.proof.GET(request("proof", address()))).status, 400);
    assert.equal((await routes.consistency.GET(request("consistency", address()))).status, 400);
    state.failure = new Error("fixture unavailable");
    for (const name of names) assert.equal((await routes[name].GET(request(name, address()))).status, 502);
  } finally { state.failure = null; state.missing = false; }
});
test("invalid requests consume budget without reaching the database", async () => {
  const ip = address(), before = state.calls.length;
  for (let i = 0; i < limits.consistency; i++) assert.equal((await routes.consistency.GET(request("consistency", ip, ""))).status, 400);
  assert.equal((await routes.consistency.GET(request("consistency", ip))).status, 429);
  assert.equal(state.calls.length, before);
});
