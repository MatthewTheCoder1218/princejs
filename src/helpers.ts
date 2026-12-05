// princejs/helpers.ts
import type { PrinceRequest } from "./prince";

// === CACHE ===
type CachedResponse = {
  __cached: true;
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
};

const isCachedResponse = (value: any): value is CachedResponse =>
  value?.__cached === true;

const reviveCached = (stored: any) => {
  if (!isCachedResponse(stored)) return stored;
  const headers = new Headers();
  for (const [key, value] of stored.headers) headers.append(key, value);
  return new Response(stored.body.slice(0), {
    status: stored.status,
    statusText: stored.statusText,
    headers,
  });
};

export const cache = (ttl: number, options?: { maxEntries?: number; key?: (req: PrinceRequest) => string }) => {
  const store = new Map<string, { data: any; exp: number }>();
  const maxEntries = options?.maxEntries ?? 1000;
  const keyFn = options?.key ?? ((req: PrinceRequest) => {
    const url = new URL(req.url);
    return `${req.method}:${url.pathname}${url.search}`;
  });

  const prune = (now: number) => {
    for (const [k, v] of store) {
      if (v.exp <= now) store.delete(k);
    }
    while (store.size > maxEntries) {
      const first = store.keys().next().value;
      if (first === undefined) break;
      store.delete(first);
    }
  };

  return (handler: any) => async (req: PrinceRequest) => {
    // Caching non-idempotent methods is almost always a bug.
    if (req.method !== "GET" && req.method !== "HEAD") return handler(req);

    // Never share authenticated/personalized responses between users unless
    // the caller supplied a custom key that accounts for identity.
    if (!options?.key && (req.headers.get("authorization") || req.headers.get("cookie"))) {
      return handler(req);
    }

    const key = keyFn(req);
    const now = Date.now();
    const cached = store.get(key);
    if (cached && cached.exp > now) return reviveCached(cached.data);
    if (cached) store.delete(key);

    const data = await handler(req);

    let storable: any = data;
    let result: any = data;

    if (data instanceof Response) {
      const contentType = data.headers.get("content-type") || "";
      const cacheControl = data.headers.get("cache-control") || "";
      // Don't cache errors, event streams, or explicit no-store responses.
      if (!data.ok || contentType.includes("text/event-stream") || cacheControl.includes("no-store")) {
        return data;
      }
      // Store bytes+headers instead of a teed Response (no body buffering leak).
      const body = await data.arrayBuffer();
      const headers: [string, string][] = [];
      data.headers.forEach((value, key) => headers.push([key, value]));
      storable = {
        __cached: true,
        status: data.status,
        statusText: data.statusText,
        headers,
        body,
      } satisfies CachedResponse;
      result = reviveCached(storable);
    }

    store.set(key, { data: storable, exp: now + ttl * 1000 });
    if (store.size > maxEntries) prune(now);
    return result;
  };
};

// === EMAIL ===
// 🔒 FIXED: Added error handling and response validation
export const email = async (to: string, subject: string, html: string) => {
  const apiKey = process.env.RESEND_KEY;
  if (!apiKey) {
    throw new Error("RESEND_KEY environment variable not configured");
  }
  
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { 
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from: "no-reply@princejs.dev", to, subject, html })
    });
    
    if (!response.ok) {
      const error: any = await response.json();
      throw new Error(`Email send failed: ${error.message || response.statusText}`);
    }
    
    return await response.json();
  } catch (error) {
    console.error("Email service error:", error);
    throw error;
  }
};

// === UPLOAD ===
export const upload = (options?: { maxSize?: number; allowedTypes?: string[]; field?: string }) => {
  const maxSize = options?.maxSize ?? 5242880; // 5MB
  const allowedTypes = options?.allowedTypes ?? ['image/jpeg', 'image/png', 'application/pdf'];
  const field = options?.field ?? 'file';

  return async (req: PrinceRequest) => {
    try {
      const contentType = req.headers.get('content-type') || '';
      if (!contentType.includes('multipart/form-data')) {
        return new Response(
          JSON.stringify({ error: 'Expected multipart/form-data' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Reject obviously oversized uploads before buffering the whole form.
      const declared = Number(req.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > maxSize + 8192) {
        return new Response(
          JSON.stringify({ error: `File too large. Max size: ${maxSize / 1024 / 1024}MB` }),
          { status: 413, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const formData = await req.formData();
      const file = formData.get(field);

      if (!file || !(file instanceof File)) {
        return new Response(
          JSON.stringify({ error: 'No file provided or invalid file' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (file.size > maxSize) {
        return new Response(
          JSON.stringify({ error: `File too large. Max size: ${maxSize / 1024 / 1024}MB` }),
          { status: 413, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (!allowedTypes.includes(file.type)) {
        return new Response(
          JSON.stringify({ error: `File type not allowed. Allowed types: ${allowedTypes.join(', ')}` }),
          { status: 415, headers: { 'Content-Type': 'application/json' } }
        );
      }

      req.files = { ...(req.files ?? {}), [field]: file };
      const fields: Record<string, string> = {};
      for (const [k, v] of formData.entries()) {
        if (typeof v === 'string') fields[k] = v;
      }
      req.parsedBody = { ...(req.parsedBody ?? {}), ...fields };

      return new Response(JSON.stringify({
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error) {
      console.error('Upload error:', error);
      return new Response(
        JSON.stringify({ error: 'Upload failed' }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        }
      );
    }
  };
};

// === SSE ===
export const sse = (options?: { heartbeat?: number; retry?: number }) => {
  const heartbeatMs = options?.heartbeat ?? 15_000;
  const retryMs = options?.retry ?? 3_000;

  return (
    req: PrinceRequest,
    next?: () => Promise<Response | undefined> | Response | undefined
  ) => {
    let controller: ReadableStreamDefaultController | undefined;
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let pendingError: any;
    const queue: Uint8Array[] = [];
    const enc = new TextEncoder();

    const stopHeartbeat = () => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const enqueue = (bytes: Uint8Array) => {
      if (closed) return;
      if (!controller) {
        queue.push(bytes);
        return;
      }
      try {
        controller.enqueue(bytes);
      } catch {
        closed = true;
        stopHeartbeat();
      }
    };

    const write = (message: string) => enqueue(enc.encode(message));

    // Attach send function before calling next() so handlers can stream
    // immediately; chunks are queued until ReadableStream.start() runs.
    req.sseSend = (data: any, event?: string, id?: string) => {
      let message = "";
      if (event) message += `event: ${event}\n`;
      if (id) message += `id: ${id}\n`;
      message += `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
      write(message);
    };
    // Let handlers stop the stream cleanly (e.g. on client unsubscribe).
    req.sseClose = () => {
      if (closed) return;
      closed = true;
      stopHeartbeat();
      try { controller?.close(); } catch { /* already closed */ }
    };

    if (retryMs > 0) write(`retry: ${retryMs}\n\n`);

    const stream = new ReadableStream({
      start(c) {
        controller = c;
        for (const chunk of queue) {
          try { c.enqueue(chunk); } catch { closed = true; break; }
        }
        queue.length = 0;
        if (closed) {
          try { c.close(); } catch { /* already closed */ }
          return;
        }
        if (pendingError !== undefined) {
          try { c.error(pendingError); } catch { /* already closed */ }
          return;
        }

        // Comment frames keep proxies from timing out an idle connection.
        if (heartbeatMs > 0 && !closed) {
          heartbeat = setInterval(() => {
            if (closed) { stopHeartbeat(); return; }
            write(": ping\n\n");
          }, heartbeatMs);
          (heartbeat as any).unref?.();
        }
      },
      cancel() {
        closed = true;
        stopHeartbeat();
      },
    });

    // Run downstream handlers/middleware so the documented
    // `app.get("/events", sse(), handler)` pattern works. Their return value
    // is intentionally ignored — SSE owns the response.
    if (next) {
      Promise.resolve()
        .then(() => next())
        .catch((err) => {
          stopHeartbeat();
          if (controller) {
            try { controller.error(err); } catch { /* already closed */ }
          } else {
            pendingError = err;
          }
        });
    }

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      }
    });
  };
};
// === STREAM ===
// Generator-based streaming for AI/LLM token output, chunked responses etc.
//
// Usage (sync callback):
//   app.get("/ai", stream((req) => {
//     req.streamSend("Hello ");
//     req.streamSend("World");
//     req.streamClose();
//   }));
//
// Usage (async generator):
//   app.get("/ai", stream(async function*(req) {
//     yield "Hello ";
//     yield "World";
//   }));
export const stream = (
  handler: (req: PrinceRequest) => AsyncGenerator<string | Uint8Array, void, unknown> | void | Promise<void>,
  options?: { contentType?: string }
) => {
  const contentType = options?.contentType ?? "text/plain; charset=utf-8";
  const enc = new TextEncoder();

  return (req: PrinceRequest) => {
    // Use a Promise to ensure we have the controller before calling the handler.
    // This works around Bun deferring ReadableStream start() asynchronously.
    let resolveController: (c: ReadableStreamDefaultController<Uint8Array>) => void;
    const controllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
      (res) => { resolveController = res; }
    );

    const readable = new ReadableStream<Uint8Array>({
      start(c) { resolveController(c); },
    });

    // Run handler after controller is ready
    controllerReady.then((controller) => {
      const enqueue = (chunk: string | Uint8Array) =>
        controller.enqueue(typeof chunk === "string" ? enc.encode(chunk) : chunk);

      req.streamSend  = enqueue;
      req.streamClose = () => controller.close();
      req.streamError = (e: any) => controller.error(e);

      let result: any;
      try {
        result = handler(req);
      } catch (e) {
        try { controller.error(e); } catch { /* already closed */ }
        return;
      }

      if (result && typeof (result as any)[Symbol.asyncIterator] === "function") {
        (async () => {
          try {
            for await (const chunk of result as AsyncGenerator<string | Uint8Array>) {
              enqueue(chunk);
            }
            controller.close();
          } catch (e) { controller.error(e); }
        })();
      } else if (result instanceof Promise) {
        result
          .then(() => { try { controller.close(); } catch {} })
          .catch((e) => { try { controller.error(e); } catch {} });
      } else {
        // Sync callback — it called streamSend/streamClose directly
        // If it didn't call streamClose, close now
        try { controller.close(); } catch {}
      }
    });

    return new Response(readable, {
      headers: {
        "Content-Type": contentType,
        "Transfer-Encoding": "chunked",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
};

// === NEW: INPUT SANITIZATION ===
// 🔒 NEW: Sanitize strings to prevent XSS attacks
export const sanitize = (input: string, type: 'text' | 'html' | 'url' = 'text'): string => {
  if (type === 'text') {
    return input.replace(/[&<>\"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#x27;',
    }[char] || char));
  }
  
  if (type === 'url') {
    try {
      const url = new URL(input);
      // Only allow http/https
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid protocol');
      return url.toString();
    } catch {
      throw new Error('Invalid URL');
    }
  }

  if (type === 'html') {
    // Do not silently return unsanitized HTML — that's an XSS footgun.
    throw new Error("sanitize('html') is not implemented; use a dedicated HTML sanitizer");
  }

  return input;
};

// === NEW: ENVIRONMENT VALIDATION ===
// 🔒 NEW: Validate required environment variables at startup
export const validateEnv = (requiredVars: string[]): Record<string, string> => {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  
  for (const key of requiredVars) {
    const value = process.env[key];
    if (!value) {
      missing.push(key);
    } else {
      env[key] = value;
    }
  }
  
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  }
  
  return env;
};

// === NEW: ERROR RESPONSE HELPER ===
// 🔒 NEW: Consistent error response formatting
export const errorResponse = (
  message: string,
  statusCode: number = 500,
  details?: any
): Response => {
  return new Response(
    JSON.stringify({
      error: message,
      ...(details && { details }),
      timestamp: new Date().toISOString(),
    }),
    {
      status: statusCode,
      headers: { 'Content-Type': 'application/json' },
    }
  );
};

// === NEW: SUCCESS RESPONSE HELPER ===
// 🔒 NEW: Consistent success response formatting
export const successResponse = (data: any, statusCode: number = 200): Response => {
  return new Response(
    JSON.stringify({
      success: true,
      data,
      timestamp: new Date().toISOString(),
    }),
    {
      status: statusCode,
      headers: { 'Content-Type': 'application/json' },
    }
  );
};