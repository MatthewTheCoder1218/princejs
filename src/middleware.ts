// princejs/middleware.ts
import type { PrinceRequest } from "./prince";
import { createHmac, randomUUID } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";

// Optional runtime deps are lazy-loaded so a plain `npm install princejs` stays
// dependency-free. Using a feature that needs `jose` without installing it
// throws a clear "install this package" error instead of a cryptic import crash.
let joseModule: any;
const loadJose = async (feature: string) => {
  if (joseModule) return joseModule;
  try {
    joseModule = await import("jose");
    return joseModule;
  } catch {
    throw new Error(
      `princejs: ${feature} uses the "jose" package, which is not installed.\n` +
      `Install it with:  npm install jose    (or: bun add jose)`
    );
  }
};

// Fast pathname extract — avoids the full URL object for logging.
const extractPathname = (url: string) => {
  const ss = url.indexOf("//");
  if (ss === -1) return "/";
  const ps = url.indexOf("/", ss + 2);
  if (ps === -1) return "/";
  const qi = url.indexOf("?", ps);
  return qi === -1 ? url.slice(ps) : url.slice(ps, qi);
};
type Next = () => Promise<Response | undefined>;
type HandlerReturn = Response | { [key: string]: any } | undefined;

export interface LoggerOptions {
  enabled?: boolean;
  errorsOnly?: boolean;      // 👈 NEW
  logHeaders?: boolean;
  logBody?: boolean;
  formatter?: (data: {
    req: PrinceRequest;
    res?: Response;
    duration: number;
    error?: any;
  }) => void;
}

export const logger = (options: LoggerOptions = {}) => {
  const {
    enabled = true,
    errorsOnly = false,
    logHeaders = false,
    logBody = false,
    formatter
  } = options;

  return async (req: PrinceRequest, next: Next) => {
    if (!enabled) return next();

    const start = Date.now();

    try {
      const res = await next();
      if (!res) return res;
      const duration = Date.now() - start;

      // 👇 Skip logging unless it's an error
      if (errorsOnly && res.status < 400) {
        return res;
      }

      if (formatter) {
        formatter({ req, res, duration });
        return res;
      }

      const log: any = {
        method: req.method,
        path: extractPathname(req.url),
        status: res.status,
        duration: `${duration}ms`
      };

      if (logHeaders) {
        log.headers = Object.fromEntries(req.headers.entries());
      }

      if (logBody && req.parsedBody) {
        log.body = req.parsedBody;
      }

      console.log(log);
      return res;
    } catch (error) {
      const duration = Date.now() - start;

      if (formatter) {
        formatter({ req, duration, error });
      } else {
        console.error({
          method: req.method,
          path: extractPathname(req.url),
          error: String(error),
          duration: `${duration}ms`
        });
      }

      throw error;
    }
  };
};

// === CORS ===
// 🐛 FIXED: bare `cors()` now allows ALL origins — the old default pinned every
// production app to `http://localhost:3000` and silently blocked real clients.
// Pass an explicit origin (or "*") to restrict. Headers are precomputed once at
// registration time so the per-request hot path only copies them.
export const cors = (origin: string = "*") => {
  const allowOrigin = origin;
  const allowMethods = 'GET, POST, PUT, DELETE, PATCH, OPTIONS';
  const allowHeaders = 'Content-Type, Authorization';

  return async (req: any, next: Function) => {
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': allowOrigin,
          'Access-Control-Allow-Methods': allowMethods,
          'Access-Control-Allow-Headers': allowHeaders,
          'Access-Control-Max-Age': '86400',
        }
      });
    }
    
    const response = await next();
    
    // Add CORS headers to actual response
    if (response) {
      const headers = new Headers(response.headers);
      headers.set('Access-Control-Allow-Origin', allowOrigin);
      headers.set('Access-Control-Allow-Methods', allowMethods);
      headers.set('Access-Control-Allow-Headers', allowHeaders);
      
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    }
    
    return response;
  };
};

// === ETag / CONDITIONAL REQUESTS ===
// 🚀 OPTIMIZED: streams and encoded/binary bodies are never buffered — only
// cacheable 2xx GET/HEAD text bodies get hashed, and the hash is a fast O(n)
// two-round trip (cyrb53) with no string allocations. A matching
// If-None-Match turns a full 200 into an empty 304.
const hashBody = (buf: Uint8Array): string => {
  let h1 = 0xdeadbeef ^ 0x2c6;
  let h2 = 0x41c6ce57 ^ 0x2c6;
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i];
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
};

export const etag = (options?: { weak?: boolean }) => {
  const weak = options?.weak ?? false;
  return async (req: PrinceRequest, next: Next) => {
    const response = await next();
    if (!response) return response;
    // Only cacheable GET/HEAD 200s — never touch mutations, errors, or redirects.
    if (req.method !== "GET" && req.method !== "HEAD") return response;
    if (response.status !== 200) return response;
    // NEVER buffer streaming or already-encoded bodies.
    const ct = response.headers.get("content-type") || "";
    if (ct.includes("event-stream") || ct.includes("octet-stream") || ct.startsWith("multipart/")) return response;
    // Skip opaque binary types — hashing these wastes a full-body buffer with
    // negligible cache benefit (images/fonts are immutable by filename).
    if (ct.startsWith("image/") || ct.startsWith("audio/") || ct.startsWith("video/") || ct.startsWith("font/")) return response;
    if (response.headers.get("content-encoding")) return response;

    const existing = response.headers.get("etag");
    let tag = existing ?? "";
    let newBody: any = null;
    if (existing) {
      newBody = response.body;
    } else {
      const buf = await response.arrayBuffer();
      tag = (weak ? "W/" : "") + `"${hashBody(new Uint8Array(buf))}"`;
      newBody = buf;
    }

    const ifNoneMatch = req.headers.get("if-none-match");
    if (ifNoneMatch === "*" || (ifNoneMatch && (ifNoneMatch === tag || ifNoneMatch.split(",").some((t) => t.trim() === tag)))) {
      // Keep the original headers (CORS, Cache-Control, Vary, …) on the 304.
      const headers = new Headers(response.headers);
      headers.set("ETag", tag);
      headers.delete("Content-Type");
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }

    if (existing) return response;
    const headers = new Headers(response.headers);
    headers.set("ETag", tag);
    return new Response(newBody, { status: response.status, statusText: response.statusText, headers });
  };
};

// === BODY SIZE LIMIT ===
// 🚀 OPTIMIZED: O(1) — checks Content-Length without ever reading the body.
// PrinceJS parses JSON/form before the middleware chain runs, so the header is
// the honest enforcement point for buffered bodies; this stays allocation-free.
// For chunked (no Content-Length) streams, pair with Bun's native
// `bodySizeLimit` in the server layer.
export const limit = (maxBytes: number, message = "Payload Too Large") => {
  const tooLarge = () => new Response(
    JSON.stringify({ error: message }),
    { status: 413, headers: { "Content-Type": "application/json" } }
  );

  return async (req: PrinceRequest, next: Next) => {
    const cl = req.headers.get("content-length");
    if (!cl) return next();
    const size = parseInt(cl, 10);
    if (!Number.isNaN(size) && size > maxBytes) return tooLarge();
    return next();
  };
};

// === JWT ===
// 🔒 FIXED: Added algorithm parameter and improved error handling
export const signJWT = async (payload: any, secret: Uint8Array, expiresIn: string, alg: string = 'HS256') => {
  const { SignJWT } = await loadJose("signJWT()");
  const jwt = await new SignJWT(payload)
    .setProtectedHeader({ alg })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(secret);
  
  return jwt;
};

export const jwt = (key: Uint8Array, options?: { algorithms?: string[] }) => {
  const algorithms = options?.algorithms ?? ["HS256", "HS512"];
  const jose = loadJose("jwt()");
  return async (req: PrinceRequest, next: Next) => {
    const auth = req.headers.get("authorization");
    
    req.user = undefined;

    if (auth?.startsWith("Bearer ")) {
      const token = auth.slice(7).trim();

      try {
        const { jwtVerify } = await jose;
        const { payload } = await jwtVerify(token, key, {
          algorithms: algorithms as any,
        });
        
        req.user = payload; 
        
      } catch {
        // A supplied-but-invalid token is an auth failure, not "anonymous".
        // Missing Authorization still falls through so jwt() can be optional.
        return new Response(
          JSON.stringify({ error: "Invalid token" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }
    }
    
    const result = await next();
    return result;
  };
};

// === RATE LIMIT ===
// Sliding-window log per IP. Unlike a fixed window, a client cannot send
// `max` requests at the end of one window and `max` again at the start of the
// next; timestamps are pruned as they age out.
export const rateLimit = (max: number, window = 60) => {
  const windowMs = window * 1000;
  const hits = new Map<string, number[]>();
  let lastSweep = Date.now();

  return async (req: PrinceRequest, next: Next) => {
    const ip = req.ip || "127.0.0.1";
    const now = Date.now();
    let log = hits.get(ip);
    if (!log) {
      log = [];
      hits.set(ip, log);
    }

    // Drop timestamps older than the window (kept sorted by push order).
    let expired = 0;
    while (expired < log.length && now - log[expired] >= windowMs) expired++;
    if (expired > 0) log.splice(0, expired);

    if (log.length >= max) {
      const retryAfter = Math.max(1, Math.ceil((log[0] + windowMs - now) / 1000));
      return new Response(
        JSON.stringify({
          error: "Too many requests",
          retryAfter
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": String(retryAfter)
          }
        }
      );
    }

    log.push(now);

    // Sweep idle IPs at most once per window so the hot path stays O(1).
    if (now - lastSweep >= windowMs) {
      lastSweep = now;
      for (const [key, entries] of hits) {
        if (entries.length === 0 || now - entries[entries.length - 1] >= windowMs) {
          hits.delete(key);
        }
      }
    }

    return next();
  };
};

// === VALIDATE ===
// Implemented in ./validate (Node-free) so the core bundle stays edge-safe.
export { validate } from "./validate";

// === AUTH GUARD ===
export const auth = (options?: { roles?: string[] }) => {
  return async (req: PrinceRequest, next: Next) => {
    if (!req.user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    }
    
    if (options?.roles) {
      const userRole = req.user.role || req.user.roles;
      const hasRole = Array.isArray(userRole) 
        ? options.roles.some(r => userRole.includes(r))
        : options.roles.includes(userRole);
        
      if (!hasRole) {
        return new Response(
          JSON.stringify({ error: "Forbidden" }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      }
    }
    
    return next();
  };
};

// === API KEY ===
export const apiKey = (options: { keys: string[]; header?: string }) => {
  const keySet = new Set(options.keys);
  const headerName = (options.header || "x-api-key").toLowerCase();
  
  return async (req: PrinceRequest, next: Next) => {
    const key = req.headers.get(headerName);
    
    if (!key || !keySet.has(key)) {
      return new Response(
        JSON.stringify({ error: "Invalid API key" }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    }
    
    req.apiKey = key;
    return next();
  };
};

// === COMPRESSION ===
export const compress = (options?: { 
  threshold?: number; 
  filter?: (req: PrinceRequest) => boolean;
}) => {
  const threshold = options?.threshold || 1024;
  const filter = options?.filter || (() => true);
  
  return async (req: PrinceRequest, next: Next) => {
    const response = await next();
    if (!response || !filter(req)) return response;
    
    const contentType = response.headers.get("content-type") || "";
    
    if (!contentType.includes("json") && 
        !contentType.includes("text") && 
        !contentType.includes("javascript") &&
        !contentType.includes("xml")) {
      return response;
    }

    // NEVER buffer streaming/event-stream bodies — await arrayBuffer/text() on an
    // endless stream (SSE, chunked output) hangs the request forever.
    if (
      contentType.includes("event-stream") ||
      contentType.includes("octet-stream") ||
      contentType.startsWith("multipart/")
    ) {
      return response;
    }
    
    // Do not double-compress responses that already claim an encoding.
    if (response.headers.get("content-encoding")) return response;

    const acceptEncoding = req.headers.get("accept-encoding") || "";
    
    if (!acceptEncoding.includes("gzip") && !acceptEncoding.includes("br")) {
      return response;
    }
    
    const body = await response.arrayBuffer();
    
    if (body.byteLength < threshold) {
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    
    // Prefer Bun's async gzip so compression doesn't block the event loop.
    // Fall back to node:zlib for Node/Deno via node compatibility.
    const bun = (globalThis as any).Bun;
    const compressed = bun?.gzip
      ? await bun.gzip(new Uint8Array(body))
      : (await import("node:zlib")).gzipSync(new Uint8Array(body));
    
    const headers = new Headers(response.headers);
    headers.delete("Content-Length");
    headers.set("Content-Encoding", "gzip");
    headers.set("Content-Length", String(compressed.length));
    
    return new Response(compressed, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  };
};

// === SESSION ===
const signSession = (secret: string, value: string) =>
  createHmac("sha256", secret).update(value).digest("base64url");

export const session = (options: { 
  secret: string; 
  maxAge?: number; 
  name?: string;
}) => {
  const sessions = new Map<string, any>();
  const cookieName = options.name || "prince.sid";
  const maxAge = options.maxAge || 3600;
  
  const interval = setInterval(() => {
    const now = Date.now();
    for (const [id, data] of sessions.entries()) {
      if (data._expires && data._expires < now) {
        sessions.delete(id);
      }
    }
  }, 300_000);
  // Don't let the cleanup timer keep the process alive.
  (interval as any).unref?.();
  
  const signedCookie = (id: string) =>
    `${id}.${signSession(options.secret, id)}`;

  return async (req: PrinceRequest, next: Next) => {
    const cookies = req.headers.get("cookie");
    let sessionId: string | undefined;
    
    if (cookies) {
      // Match an optionally-signed `id.signature` session cookie.
      const safeName = cookieName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = cookies.match(new RegExp(`${safeName}=([^;]+)`));
      const value = match?.[1];
      if (value) {
        const dot = value.indexOf(".");
        const id = dot === -1 ? value : value.slice(0, dot);
        const signature = dot === -1 ? undefined : value.slice(dot + 1);
        // Only trust the session id if its signature verifies against the secret.
        if (
          signature !== undefined &&
          signature === signSession(options.secret, id) &&
          sessions.has(id)
        ) {
          sessionId = id;
        }
      }
    }
    
    if (sessionId) {
      const existing = sessions.get(sessionId);
      // Expired sessions must not stay valid until the 5-minute sweep.
      if (existing && (!existing._expires || existing._expires > Date.now())) {
        req.session = existing;
      } else {
        sessions.delete(sessionId);
        sessionId = undefined;
      }
    }

    if (!sessionId) {
      sessionId = randomUUID();
      req.session = { _expires: Date.now() + maxAge * 1000 };
    }
    
    // Track if session was destroyed
    let sessionDestroyed = false;
    
    req.session.destroy = () => {
      if (sessionId) {
        sessions.delete(sessionId);
        sessionDestroyed = true;
      }
    };
    
    const response = await next();
    if (!response) return response;
    
    const headers = new Headers(response.headers);
    
    // Only save session if it wasn't destroyed
    if (!sessionDestroyed) {
      req.session._expires = Date.now() + maxAge * 1000;
      sessions.set(sessionId, req.session);
      
      headers.append("Set-Cookie", 
        `${cookieName}=${signedCookie(sessionId)}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Path=/`
      );
    }
    
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  };
};
// === SECURE HEADERS ===
export const secureHeaders = (options?: {
  xFrameOptions?: string;
  xContentTypeOptions?: boolean;
  xXssProtection?: string;
  strictTransportSecurity?: string;
  referrerPolicy?: string;
  permissionsPolicy?: string;
  contentSecurityPolicy?: string;
}) => {
  const opts = options ?? {};
  return async (req: PrinceRequest, next: Next) => {
    const response = await next();
    if (!response) return response;
    const headers = new Headers(response.headers);
    headers.set("X-Frame-Options",           opts.xFrameOptions            ?? "SAMEORIGIN");
    headers.set("X-XSS-Protection",          opts.xXssProtection           ?? "1; mode=block");
    headers.set("Referrer-Policy",           opts.referrerPolicy           ?? "strict-origin-when-cross-origin");
    if (opts.xContentTypeOptions !== false)
      headers.set("X-Content-Type-Options",  "nosniff");
    if (opts.strictTransportSecurity !== "")
      headers.set("Strict-Transport-Security", opts.strictTransportSecurity ?? "max-age=31536000; includeSubDomains");
    if (opts.permissionsPolicy)
      headers.set("Permissions-Policy",      opts.permissionsPolicy);
    if (opts.contentSecurityPolicy)
      headers.set("Content-Security-Policy", opts.contentSecurityPolicy);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
};

// === REQUEST TIMEOUT ===
export const timeout = (ms: number, message = "Request Timeout") => {
  return async (req: PrinceRequest, next: Next) => {
    // Expose an AbortSignal so long-running handlers/fetches can stop cleanly.
    // Request.signal is a prototype getter, so shadow it with an own property.
    const controller = new AbortController();
    try {
      Object.defineProperty(req, "signal", {
        value: controller.signal,
        configurable: true,
      });
    } catch {
      // Some runtimes lock the property down; timeout still returns 408.
    }
    req.abort = () => controller.abort();

    let timer: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(
          new Response(JSON.stringify({ error: message }), {
            status: 408,
            headers: { "Content-Type": "application/json" }
          })
        );
      }, ms);
    });
    try {
      return await Promise.race([next(), timeoutPromise]);
    } finally {
      clearTimeout(timer!);
    }
  };
};

// === REQUEST ID ===
export const requestId = (options?: { header?: string; generator?: () => string }) => {
  const header = options?.header ?? "X-Request-ID";
  const generate = options?.generator ?? (() => crypto.randomUUID());
  return async (req: PrinceRequest, next: Next) => {
    const id = req.headers.get(header) ?? generate();
    req.id = id;
    const response = await next();
    if (!response) return response;
    const headers = new Headers(response.headers);
    headers.set(header, id);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
};

// === IP RESTRICTION ===
export const ipRestriction = (options: { allowList?: string[]; denyList?: string[] }) => {
  const allow = options.allowList ? new Set(options.allowList) : null;
  const deny  = options.denyList  ? new Set(options.denyList)  : null;
  return async (req: PrinceRequest, next: Next) => {
    const ip = req.ip ?? "127.0.0.1";
    if (deny  && deny.has(ip))  return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
    if (allow && !allow.has(ip)) return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
    return next();
  };
};

// === STATIC FILES ===
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "text/javascript; charset=utf-8",
  ".mjs":  "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt":  "text/plain; charset=utf-8",
  ".xml":  "application/xml; charset=utf-8",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif":  "image/gif",
  ".svg":  "image/svg+xml",
  ".webp": "image/webp",
  ".ico":  "image/x-icon",
  ".woff": "font/woff",
  ".woff2":"font/woff2",
  ".ttf":  "font/ttf",
  ".pdf":  "application/pdf",
};

// Portable static file serving using node:fs — works under Bun, Node, Deno, and
// Cloudflare's Node compat. Bun.file is bun-only; fs keeps this cross-runtime.
export const serveStatic = (root: string) => {
  const base = resolve(root);
  let baseReal: string | undefined;

  return async (req: PrinceRequest, next: Next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let pathname = "/";
    try {
      pathname = decodeURIComponent(extractPathname(req.url));
    } catch {
      return next();
    }
    const filePath = resolve(base, "." + pathname);
    // Guard against path traversal ("/../secret.txt" must stay inside root).
    if (filePath !== base && !filePath.startsWith(base + sep)) return next();

    if (!baseReal) baseReal = await realpath(base).catch(() => base);
    const rootReal = baseReal;

    for (const candidate of [filePath, join(filePath, "index.html")]) {
      try {
        // Resolve symlinks and re-check so a link inside the root cannot point
        // outside it (e.g. /public/link -> /etc/passwd).
        const real = await realpath(candidate);
        if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;

        const info = await stat(real);
        if (!info.isFile()) continue;

        const ext = extname(real).toLowerCase();
        const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
        const lastModified = new Date(info.mtimeMs).toUTCString();
        const headers = new Headers({
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          "ETag": etag,
          "Last-Modified": lastModified,
          "Accept-Ranges": "bytes",
        });

        // Conditional GET — browsers revalidate without refetching the body.
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers });
        }

        let start = 0;
        let end = info.size - 1;
        let status = 200;

        const range = req.headers.get("range");
        const rangeMatch = range?.match(/^bytes=(\d*)-(\d*)$/);
        if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
          start = rangeMatch[1] ? Number(rangeMatch[1]) : Math.max(0, info.size - Number(rangeMatch[2]));
          end = rangeMatch[2] && rangeMatch[1] ? Number(rangeMatch[2]) : info.size - 1;
          end = Math.min(end, info.size - 1);
          if (start > end || start >= info.size) {
            headers.set("Content-Range", `bytes */${info.size}`);
            return new Response(null, { status: 416, headers });
          }
          status = 206;
          headers.set("Content-Range", `bytes ${start}-${end}/${info.size}`);
        }

        const length = end - start + 1;
        headers.set("Content-Length", String(length));

        if (req.method === "HEAD") {
          return new Response(null, { status, headers });
        }

        // Bun.file streams from disk lazily; readFile is the portable fallback.
        const bunFile = (globalThis as any).Bun?.file?.(real);
        const body = bunFile
          ? (status === 206 ? bunFile.slice(start, end + 1) : bunFile)
          : (await readFile(real)).subarray(start, end + 1);

        return new Response(body, { status, headers });
      } catch {
        // File not found or not readable, try next candidate.
      }
    }
    return next();
  };
};

// === JWKS / JWK AUTH ===
// Extends jwt() to also accept a JWKS URL string for Auth0, Clerk, Supabase etc.

export const jwks = (jwksUrl: string, options?: { algorithms?: string[] }) => {
  let JWKS: any;
  return async (req: PrinceRequest, next: Next) => {
    const auth = req.headers.get("authorization");
    req.user = undefined;
    if (auth?.startsWith("Bearer ")) {
      const token = auth.slice(7).trim();
      const { jwtVerify, createRemoteJWKSet } = await loadJose("jwks()");
      JWKS ??= createRemoteJWKSet(new URL(jwksUrl));
      try {
        const { payload } = await jwtVerify(token, JWKS, {
          algorithms: (options?.algorithms ?? ["RS256", "RS512", "ES256", "ES512"]) as any,
        });
        req.user = payload;
      } catch {}
    }
    return next();
  };
};

// === TRIM TRAILING SLASH ===
// Redirects /users/ → /users with a 301. Does nothing for root "/".
export const trimTrailingSlash = (statusCode: 301 | 302 = 301) => {
  const mw = async (req: PrinceRequest, next: Next) => next();
  (mw as any).__trimTrailingSlash = statusCode;
  return mw;
};

// === CSRF PROTECTION ===
// Double-submit cookie pattern: the token is exposed in a (non-HttpOnly) cookie
// so client JS can echo it back in the header for state-changing requests.
export const csrf = (options?: { cookieName?: string; headerName?: string; keyLength?: number; secure?: boolean }) => {
  const cookieName = options?.cookieName ?? "csrf";
  const headerName = options?.headerName ?? "x-csrf-token";
  const keyLength = options?.keyLength ?? 32;
  // False by default so it works over plain http dev servers (localhost).
  const secure = options?.secure ?? false;
  
  const generateToken = () =>
    Array.from(
      globalThis.crypto.getRandomValues(new Uint8Array(keyLength)),
      (b) => b.toString(16).padStart(2, '0')
    ).join('');

  return async (req: PrinceRequest, next: Next) => {
    let token = req.cookies?.[cookieName];
    // Issued on first visit if absent — exposed in a non-HttpOnly cookie so
    // client JS can echo it back via the header on state-changing requests.
    if (!token) token = generateToken();
    
    // For state-changing requests, validate the double-submitted token.
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const provided = req.headers.get(headerName);
      if (!provided || provided !== token) {
        return new Response(
          JSON.stringify({ error: "CSRF validation failed" }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      }
    }
    
    const response = await next();
    if (!response) return response;
    
    const headers = new Headers(response.headers);
    // Persist/rotate the token so the client always has a current value.
    headers.append("Set-Cookie", 
      `${cookieName}=${token}; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=3600`
    );
    
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  };
};

// === MIDDLEWARE COMBINATORS ===

// every(mw1, mw2) — all middleware must pass (short-circuits on first rejection)
export const every = (...middlewares: ((req: PrinceRequest, next: Next) => any)[]) => {
  return async (req: PrinceRequest, next: Next) => {
    let idx = 0;
    const run = async (): Promise<Response | undefined> => {
      if (idx >= middlewares.length) return next();
      const mw = middlewares[idx++];
      return mw(req, run);
    };
    return run();
  };
};

// some(mw1, mw2) — first middleware to call next() wins; if all reject, returns last rejection
export const some = (...middlewares: ((req: PrinceRequest, next: Next) => any)[]) => {
  return async (req: PrinceRequest, next: Next) => {
    let lastRejection: Response | undefined;
    for (const mw of middlewares) {
      let passed = false;
      const result = await mw(req, async () => { passed = true; return next(); });
      if (passed) return result;
      lastRejection = result;
    }
    return lastRejection!;
  };
};

// except(path, mw) — applies middleware to all paths EXCEPT the given one (or array of paths)
export const except = (paths: string | string[], ...middlewares: ((req: PrinceRequest, next: Next) => any)[]) => {
  const excluded = new Set(Array.isArray(paths) ? paths : [paths]);
  const combined = every(...middlewares);
  return async (req: PrinceRequest, next: Next) => {
    const url = req.url;
    const ss = url.indexOf("//");
    const pathStart = ss === -1 ? 0 : url.indexOf("/", ss + 2);
    const qIdx = url.indexOf("?", pathStart);
    const pathname = pathStart === -1 ? "/" : (qIdx === -1 ? url.slice(pathStart) : url.slice(pathStart, qIdx));
    if (excluded.has(pathname)) return next();
    return combined(req, next);
  };
};