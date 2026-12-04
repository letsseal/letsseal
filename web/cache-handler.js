const { promises: fs } = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

const ROOT = path.join(
  process.env.NEXT_CACHE_DIR ||
    process.env.CACHE_DIRECTORY ||
    path.join(os.tmpdir(), "letsseal-next-cache"),
  "isr",
);

const UNBUILT = "no-build-id";

let dirPromise = null;
function cacheDir(serverDistDir) {
  if (!dirPromise) {
    const distDir = serverDistDir ? path.dirname(serverDistDir) : path.join(process.cwd(), ".next");
    dirPromise = fs.readFile(path.join(distDir, "BUILD_ID"), "utf8").then(
      (id) => {
        const trimmed = id.trim();
        return path.join(ROOT, /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : UNBUILT);
      },
      (err) => {
        if (err && err.code === "ENOENT") return path.join(ROOT, UNBUILT);
        dirPromise = null;
        throw err;
      },
    );
  }
  return dirPromise;
}

let ready = null;
function ensureDir(dir) {
  if (!ready) ready = fs.mkdir(dir, { recursive: true }).catch(() => {});
  return ready;
}

const fileFor = (dir, key) => path.join(dir, `${createHash("sha256").update(String(key)).digest("hex")}.json`);

function reviveBuffers(value) {
  if (Array.isArray(value)) return value.map(reviveBuffers);
  if (value && typeof value === "object") {
    if (value.type === "Buffer" && Array.isArray(value.data)) return Buffer.from(value.data);
    for (const k of Object.keys(value)) value[k] = reviveBuffers(value[k]);
  }
  return value;
}

module.exports = class CacheHandler {
  constructor(options) {
    this.options = options;
  }

  async get(key) {
    try {
      const dir = await cacheDir(this.options && this.options.serverDistDir);
      const raw = await fs.readFile(fileFor(dir, key), "utf8");
      const entry = JSON.parse(raw);
      if (Array.isArray(entry.tags) && entry.tags.length) {
        for (const tag of entry.tags) {
          const at = await this.#tagInvalidatedAt(dir, tag);
          if (at && entry.lastModified <= at) return null;
        }
      }
      return { value: reviveBuffers(entry.value), lastModified: entry.lastModified };
    } catch {
      return null; 
    }
  }

  async set(key, data, ctx) {
    const entry = {
      value: data,
      lastModified: Date.now(),
      tags: (ctx && ctx.tags) || [],
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const dir = await cacheDir(this.options && this.options.serverDistDir);
        await ensureDir(dir);
        const target = fileFor(dir, key);
        const tmp = `${target}.${process.pid}.${Math.floor(performance.now() * 1000)}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(entry), "utf8");
        await fs.rename(tmp, target);
        return;
      } catch {
        ready = null;
      }
    }
  }

  async revalidateTag(tags) {
    const list = Array.isArray(tags) ? tags : [tags];
    for (const tag of list) {
      try {
        const dir = await cacheDir(this.options && this.options.serverDistDir);
        await fs.mkdir(path.join(dir, "tags"), { recursive: true });
        await fs.writeFile(this.#tagFile(dir, tag), String(Date.now()), "utf8");
      } catch {
      }
    }
  }

  #tagFile(dir, tag) {
    return path.join(dir, "tags", `${createHash("sha256").update(String(tag)).digest("hex")}`);
  }

  async #tagInvalidatedAt(dir, tag) {
    try {
      return Number(await fs.readFile(this.#tagFile(dir, tag), "utf8")) || 0;
    } catch {
      return 0;
    }
  }
};
