import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const APEX = "letsseal.org";
const VERIFY_HOST = "verify.letsseal.org";
const APP_HOST = "app.letsseal.org";
const CANONICAL_HOSTS = new Set([
  APEX,
  VERIFY_HOST,
  APP_HOST,
  "letsseal.com",
  "www.letsseal.com",
  "letseal.org",
  "www.letseal.org",
  "www.letsseal.org",
]);

const VERIFY_PREFIXES = ["/verify", "/d/", "/report", "/api", "/_next", "/favicon", "/robots", "/sitemap", "/icon", "/trusted_root", "/trust-metadata", "/revocations", "/invite"];
const ALIAS_HOSTS = new Set([
  "letsseal.com",
  "www.letsseal.com",
  "letseal.org",
  "www.letseal.org",
  "www.letsseal.org",
]);

const SHARED_PREFIXES = ["/site", "/verify", "/d/", "/report", "/api", "/_next", "/favicon", "/robots", "/sitemap", "/llms", "/SPEC", "/trusted_root", "/trust-metadata", "/revocations", "/invite", "/bimi"];

function cspStrict(nonce: string): string {
  return baseCsp(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
}

function cspLegacy(): string {
  return baseCsp("script-src 'self' 'unsafe-inline'");
}

function baseCsp(scriptSrc: string): string {
  return [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    scriptSrc,
  ].join("; ");
}

function isStaticPage(host: string, pathname: string): boolean {
  return (
    host === APEX ||
    host === VERIFY_HOST ||
    pathname === "/verify" ||
    pathname.startsWith("/verify/") ||
    pathname.startsWith("/site")
  );
}

type Sec = { csp: string; strict: boolean; nonce: string };

function reqHeaders(request: NextRequest, sec: Sec): Headers {
  const h = new Headers(request.headers);
  h.set("x-nonce", sec.nonce);
  h.set("Content-Security-Policy", sec.csp);
  return h;
}

function withSecurity(request: NextRequest, sec: Sec, res?: NextResponse): NextResponse {
  const out = res ?? (sec.strict
    ? NextResponse.next({ request: { headers: reqHeaders(request, sec) } })
    : NextResponse.next());
  out.headers.set("Content-Security-Policy", sec.csp);
  return out;
}

function csrfViolation(request: NextRequest): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const p = request.nextUrl.pathname;
  if (!p.startsWith("/api/")) return false;
  if (p.startsWith("/api/v1/") || p.startsWith("/api/auth/")) return false;
  const origin = request.headers.get("origin");
  if (!origin) return false; 
  let originHost: string;
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return true; }
  const host = (request.headers.get("host") || "").toLowerCase();
  return originHost !== host;
}

const notFound = () =>
  new NextResponse("Not found", { status: 404, headers: { "content-type": "text/plain" } });

function normaliseHost(raw: string): string | null {
  const match = /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.?)(?::([0-9]{1,5}))?$/.exec(raw);
  if (!match) return null;
  if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535)) return null;
  const host = match[1].toLowerCase().replace(/\.$/, "");
  if (host.length > 253 || host.split(".").some((label) =>
    label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
  return host;
}

function requestHost(raw: string | null): string | null {
  if (!raw) return null;
  const host = normaliseHost(raw);
  if (!host) return null;
  if (CANONICAL_HOSTS.has(host)) return host;
  if (process.env.NODE_ENV !== "production" && (host === "localhost" || host === "127.0.0.1")) return host;
  const extra = (process.env.APP_ALLOWED_HOSTS ?? "").split(",").map((value) => normaliseHost(value.trim()));
  return extra.includes(host) ? host : null;
}

export async function proxy(request: NextRequest) {
  const url = request.nextUrl;
  const host = requestHost(request.headers.get("host"));
  if (!host) return notFound();
  const nonce = btoa(crypto.randomUUID());
  const strict = !isStaticPage(host, url.pathname);
  const sec: Sec = { csp: strict ? cspStrict(nonce) : cspLegacy(), strict, nonce };

  if (csrfViolation(request)) {
    return withSecurity(request, sec, NextResponse.json({ error: "cross-site request blocked" }, { status: 403 }));
  }

  if (ALIAS_HOSTS.has(host)) {
    return NextResponse.redirect(`https://${APEX}${url.pathname}${url.search}`, 308);
  }

  if (host === VERIFY_HOST) {
    const p = url.pathname;
    if (p === "/" || p === "/verify") {
      const rewritten = new URL(request.url);
      rewritten.pathname = "/verify";
      return withSecurity(request, sec, NextResponse.rewrite(rewritten));
    }
    const belongsHere = VERIFY_PREFIXES.some((pre) => p === pre || p.startsWith(pre));
    if (!belongsHere) {
      return NextResponse.redirect(`https://${APP_HOST}${p}${url.search}`, 307);
    }
    return withSecurity(request, sec);
  }

  if (host === APP_HOST) {
    if (url.pathname === "/") {
      const rewritten = new URL(request.url);
      rewritten.pathname = "/app";
      return withSecurity(request, sec, NextResponse.rewrite(rewritten, strict ? { request: { headers: reqHeaders(request, sec) } } : undefined));
    }
    return withSecurity(request, sec);
  }

  if (host === APEX) {
    const p = url.pathname;
    const isShared = SHARED_PREFIXES.some((pre) => p === pre || p.startsWith(pre));
    if (!isShared) {
      const rewritten = new URL(request.url);
      rewritten.pathname = p === "/" ? "/site" : `/site${p}`;
      return withSecurity(request, sec, NextResponse.rewrite(rewritten));
    }
  }

  return withSecurity(request, sec);
}

export const config = {
  matcher: ["/:path*"],
};
