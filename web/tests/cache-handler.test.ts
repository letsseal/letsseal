import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function handlerIn(dir: string, serverDistDir?: string) {
  process.env.NEXT_CACHE_DIR = dir;
  delete require.cache[require.resolve("../cache-handler.js")];
  const CacheHandler = require("../cache-handler.js");
  return new CacheHandler(serverDistDir ? { serverDistDir } : {});
}

test("a value survives a set and get", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    await h.set("/site", { kind: "PAGE", html: "<p>hello</p>" }, { tags: [] });
    const got = await h.get("/site");
    assert.ok(got, "a value that was just stored must be readable");
    assert.equal(got.value.html, "<p>hello</p>");
    assert.equal(typeof got.lastModified, "number");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Buffer body survives the round trip as a Buffer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    const body = Buffer.from(JSON.stringify({ tlogs: [{ logId: "x" }] }), "utf8");
    await h.set("/trusted_root.json", { kind: "APP_ROUTE", status: 200, body }, { tags: [] });
    const got = await h.get("/trusted_root.json");
    assert.ok(got, "a value that was just stored must be readable");
    assert.ok(Buffer.isBuffer(got.value.body), "the body must come back as a Buffer, not a plain object");
    assert.equal(got.value.body.toString("utf8"), body.toString("utf8"));
    assert.notEqual(String(got.value.body), "[object Object]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a nested Buffer is restored wherever it sits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    await h.set("/nested", {
      kind: "APP_ROUTE",
      body: Buffer.from("top"),
      headers: { etag: "w/1" },
      parts: [{ body: Buffer.from("inner") }],
    }, { tags: [] });
    const got = await h.get("/nested");
    assert.ok(Buffer.isBuffer(got.value.body));
    assert.ok(Buffer.isBuffer(got.value.parts[0].body), "a Buffer nested in an array must be restored too");
    assert.equal(got.value.parts[0].body.toString(), "inner");
    assert.equal(got.value.headers.etag, "w/1", "ordinary values must be untouched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key that was never stored misses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    assert.equal(await handlerIn(dir).get("/never-written"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keys with slashes and queries do not collide or escape the directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    await h.set("/a/b?x=1", { html: "first" }, { tags: [] });
    await h.set("../../escape", { html: "second" }, { tags: [] });
    assert.equal((await h.get("/a/b?x=1")).value.html, "first");
    assert.equal((await h.get("../../escape")).value.html, "second");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revalidateTag invalidates entries carrying that tag, and only those", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    await h.set("/tagged", { html: "stats" }, { tags: ["network-stats"] });
    await h.set("/untagged", { html: "static" }, { tags: ["something-else"] });
    assert.ok(await h.get("/tagged"), "stored and readable before invalidation");

    await new Promise((r) => setTimeout(r, 5));
    await h.revalidateTag("network-stats");

    assert.equal(await h.get("/tagged"), null, "a tagged entry must go stale");
    assert.ok(await h.get("/untagged"), "an entry with other tags must survive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unwritable cache directory degrades to misses rather than throwing", async () => {
  const base = mkdtempSync(join(tmpdir(), "isr-"));
  const asFile = join(base, "not-a-directory");
  writeFileSync(asFile, "");
  try {
    const h = handlerIn(join(asFile, "cache"));
    await assert.doesNotReject(() => h.set("/x", { html: "y" }, { tags: [] }));
    assert.equal(await h.get("/x"), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("importing the handler never touches the filesystem", async () => {
  const base = mkdtempSync(join(tmpdir(), "isr-"));
  const unused = join(base, "never-created");
  try {
    handlerIn(unused);
    assert.equal(existsSync(unused), false,
      "the cache directory must not be created until something is actually written");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an entry from an earlier build is never served by a later one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  const dist = mkdtempSync(join(tmpdir(), "dist-"));
  try {
    mkdirSync(join(dist, "server"), { recursive: true });
    writeFileSync(join(dist, "BUILD_ID"), "buildone");
    const before = handlerIn(dir, join(dist, "server"));
    await before.set(
      "/site/how-it-works",
      { kind: "PAGE", html: '<link rel="stylesheet" href="/_next/static/chunks/oldbuild.css">' },
      { tags: [] },
    );
    assert.ok(await before.get("/site/how-it-works"), "readable while its own build is the one running");

    writeFileSync(join(dist, "BUILD_ID"), "buildtwo");
    const after = handlerIn(dir, join(dist, "server"));
    assert.equal(
      await after.get("/site/how-it-works"),
      null,
      "a page rendered by an earlier build must miss, or it serves that build's asset URLs",
    );

    assert.deepEqual(readdirSync(join(dir, "isr")), ["buildone"], "a miss must not create a namespace");

    await after.set("/site/how-it-works", { kind: "PAGE", html: "rendered by buildtwo" }, { tags: [] });
    assert.equal((await after.get("/site/how-it-works")).value.html, "rendered by buildtwo");
    assert.deepEqual(
      readdirSync(join(dir, "isr")).sort(),
      ["buildone", "buildtwo"],
      "each build keeps its own namespace",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
  }
});

test("with no BUILD_ID to read, the cache still stores and returns entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  const dist = mkdtempSync(join(tmpdir(), "dist-"));
  try {
    mkdirSync(join(dist, "server"), { recursive: true });
    const h = handlerIn(dir, join(dist, "server"));
    await h.set("/site", { html: "unbuilt" }, { tags: [] });
    const got = await h.get("/site");
    assert.ok(got, "a missing BUILD_ID must not disable the cache");
    assert.equal(got.value.html, "unbuilt");
    assert.deepEqual(readdirSync(join(dir, "isr")), ["no-build-id"], "and it lands in the fixed namespace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
  }
});

test("a tag tombstone from an earlier build cannot invalidate a later build's entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  const dist = mkdtempSync(join(tmpdir(), "dist-"));
  try {
    mkdirSync(join(dist, "server"), { recursive: true });
    writeFileSync(join(dist, "BUILD_ID"), "buildone");
    await handlerIn(dir, join(dist, "server")).revalidateTag("network-stats");

    writeFileSync(join(dist, "BUILD_ID"), "buildtwo");
    const after = handlerIn(dir, join(dist, "server"));
    await after.set("/site", { html: "fresh" }, { tags: ["network-stats"] });
    const got = await after.get("/site");
    assert.ok(got, "an entry written after the deploy must not be stale on arrival");
    assert.equal(got.value.html, "fresh");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
  }
});

test("a cache directory removed after startup is recreated on the next write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isr-"));
  try {
    const h = handlerIn(dir);
    await h.set("/first", { html: "one" }, { tags: [] });
    assert.ok(await h.get("/first"), "stored before the directory is removed");

    rmSync(join(dir, "isr"), { recursive: true, force: true });
    assert.equal(await h.get("/first"), null, "the entry is gone with the directory");

    await h.set("/second", { html: "two" }, { tags: [] });
    const back = await h.get("/second");
    assert.ok(back, "the next write must recreate the directory rather than give up");
    assert.equal(back.value.html, "two");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
