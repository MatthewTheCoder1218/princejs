// princejs/middleware.ts
import type { PrinceRequest } from "./prince";
import type { z } from "zod";
import { createHmac, randomUUID } from "node:crypto";
import { extname, join, normalize, resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";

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

const normalizePath = (p: string) => normalize(resolve(p).replace(/\\/g, "/")).replace(/\/$/, "");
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
      return new Response(null, { status: 304, headers: { ETag: tag } });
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
        
      } catch (err) {
        // 🔒 FIXED: Log error type but don't expose details to client
        console.error("JWT Verification Failed: Invalid token");
      }
    }
    
    const result = await next();
    return result;
  };
};

// === RATE LIMIT ===
// 🚀 PERFORMANCE: Improved cleanup logic and better memory management
export const rateLimit = (max: number, window = 60) => {
  const store: Record<string, number> = {};
  let lastCleanup = Date.now();
  
  return async (req: PrinceRequest, next: Next) => {
    const ip = req.ip || "127.0.0.1";
    const bucket = Math.floor(Date.now() / (window * 1000));
    const key = `${ip}:${bucket}`;
    
    store[key] = (store[key] || 0) + 1;
    
    if (store[key] > max) {
      return new Response(
        JSON.stringify({ 
          error: "Too many requests", 
          retryAfter: window 
        }), 
        { 
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": String(window)
          }
        }
      );
    }
    
    // 🚀 Cleanup old entries every 10 seconds instead of random
    if (Date.now() - lastCleanup > 10000) {
      lastCleanup = Date.now();
      const currentBucket = Math.floor(Date.now() / (window * 1000));
      Object.keys(store).forEach(k => {
        // Key format: `ip:bucket` — but IPv6 addresses contain ":" (e.g. "::1:12345").
        // Use the LAST colon so IPv6 IPs still parse the bucket correctly.
        const lastColon = k.lastIndexOf(":");
        const bucket = parseInt(k.slice(lastColon + 1), 10);
        if (!Number.isNaN(bucket) && currentBucket - bucket > 2) delete store[k];
      });
    }
    
    return next();
  };
};

// === VALIDATE ===
export const validate = (schema: z.ZodSchema) => {
  return async (req: any, next: Function) => {
    let bodyData = req.parsedBody;
    
    // Mark that we've attempted to parse the body (even if validation fails)
    let bodyParsed = false;
    
    // If parsedBody is not set, parse it now
    if (!bodyData && ["POST", "PUT", "PATCH"].includes(req.method)) {
      const ct = req.headers.get("content-type") || "";
      
      if (ct.includes("application/json")) {
        try {
          const clonedReq = req.clone();
          const text = await clonedReq.text();
          if (text) {
            bodyData = JSON.parse(text);
            bodyParsed = true;
          }
        } catch (parseError) {
          return new Response(
            JSON.stringify({ error: 'Invalid JSON' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
      } else if (ct.includes("application/x-www-form-urlencoded")) {
        try {
          const clonedReq = req.clone();
          const text = await clonedReq.text();
          bodyData = Object.fromEntries(new URLSearchParams(text));
          bodyParsed = true;
        } catch (parseError) {
          return new Response(
            JSON.stringify({ error: 'Invalid form data' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
    }
    
    // Validate the body data
    if (bodyData) {
      const result = schema.safeParse(bodyData);
      
      if (!result.success) {
        // Set a flag to prevent double parsing even though validation failed
        if (bodyParsed) {
          req.parsedBody = bodyData; // Set the invalid data to prevent re-parsing
        }
        return new Response(
          JSON.stringify({ 
            error: 'Validation failed', 
            details: result.error.issues.map(e => ({
              path: e.path.join('.'),
              message: e.message
            }))
          }),
          { 
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          }
        );
      }
      
      req.parsedBody = result.data;
      Object.defineProperty(req, 'body', { 
        value: result.data,
        writable: true,
        configurable: true 
      });
    }
    
    return next();
  };
};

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
    
    // Bun.gzipSync for the Bun runtime, node:zlib everywhere else (Node/Deno via
    // node compatibility). Keeps the middleware portable across runtimes.
    const gzip = (globalThis as any).Bun?.gzipSync
      ?? (await import("node:zlib")).gzipSync;
    const compressed = gzip(new Uint8Array(body));
    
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
      const match = cookies.match(new RegExp(`${cookieName}=([^;]+)`));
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
    
    if (sessionId && sessions.has(sessionId)) {
      req.session = sessions.get(sessionId);
    } else {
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
    let timer: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<Response>((resolve) => {
      timer = setTimeout(() => resolve(
        new Response(JSON.stringify({ error: message }), {
          status: 408,
          headers: { "Content-Type": "application/json" }
        })
      ), ms);
    });
    try {
      const result = await Promise.race([next(), timeoutPromise]);
      return result;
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

    for (const candidate of [filePath, join(filePath, "index.html")]) {
      try {
        const content = await readFile(candidate);
        if (content !== undefined) {
          const ext = extname(candidate).toLowerCase();
          return new Response(content, {
            status: 200,
            headers: {
              "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
            },
          });
        }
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