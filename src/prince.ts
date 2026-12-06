// prince.ts - Complete framework with route-level middleware
/// <reference types="bun-types" />
import type { OpenAPIBuilder, ScalarOptions } from "./scheduler";
import { openapi as buildOpenAPI, renderScalarHtml } from "./scheduler";
import type { z } from "zod";

type Next = () => Promise<Response>;
type Middleware = (req: PrinceRequest, next: Next) => Promise<Response | undefined> | Response | undefined;
type HandlerResult = Response | Record<string, any> | string | Uint8Array;

interface PrinceRequestExtras {
  files?: Record<string, File>;
  user?: any;
  session?: any;
  apiKey?: string;
  sseSend?: (data: any, event?: string, id?: string) => void;
  streamSend?: (chunk: string | Uint8Array) => void;
  streamClose?: () => void;
  streamError?: (e: any) => void;
  cookies?: Record<string, string>;
  ip?: string;
  id?: string;
  abort?: () => void;
  [key: string]: any;
}

export interface PrinceRequest extends Request, PrinceRequestExtras {
  parsedBody?: any;
  params?: Record<string, string>;
  query?: URLSearchParams;
}

// Lifecycle hooks
export type OnRequest = (req: PrinceRequest) => void | Promise<void>;
export type OnBeforeHandle = (req: PrinceRequest, path: string, method: string) => void | Promise<void>;
export type OnAfterHandle = (req: PrinceRequest, res: Response, path: string, method: string) => void | Promise<void>;
export type OnError = (err: any, req: PrinceRequest, path: string, method: string) => void | Promise<void>;

interface WebSocketHandler {
  open?: (ws: any) => void;
  message?: (ws: any, msg: string | Buffer) => void;
  close?: (ws: any, code?: number, reason?: string) => void;
  drain?: (ws: any) => void;
}

type RouteHandler = (req: PrinceRequest) => Promise<HandlerResult> | HandlerResult;

type RouteEntry = {
  method: string;
  path: string;
  parts: string[];
  handler: RouteHandler;
  middlewares: Middleware[];
};

interface RadixNode {
  pattern: string;
  handlers: Record<string, RouteHandler>;
  middlewares: Record<string, Middleware[]>;
  // Pre-composed: global middlewares + route middlewares merged at registration time
  composedMiddlewares: Record<string, Middleware[]>;
  // All methods registered at this node — used for 405 detection without a scan
  allowedMethods: Set<string>;
  children: RadixNode[];
  paramName?: string;
  isWildcard?: boolean;
  isCatchAll?: boolean;
}

// Simple plugin type: receives the app instance and optional options
export type PrincePlugin<TOptions = any> = (
  app: Prince,
  options?: TOptions
) => void | Promise<void>;

class ResponseBuilder {
  private _status = 200;
  private _headers: Record<string, string | string[]> = {};
  private _body: any = null;

  status(code: number) {
    this._status = code;
    return this;
  }

  header(key: string, value: string) {
    this._headers[key] = value;
    return this;
  }

  json(data: any) {
    this._headers["Content-Type"] = "application/json";
    this._body = JSON.stringify(data);
    return this;
  }

  text(data: string) {
    this._headers["Content-Type"] = "text/plain";
    this._body = data;
    return this;
  }

  html(data: string) {
    this._headers["Content-Type"] = "text/html";
    this._body = data;
    return this;
  }

  redirect(url: string, status = 302) {
    this._status = status;
    this._headers["Location"] = url;
    return this;
  }

  cookie(name: string, value: string, options?: { maxAge?: number; path?: string; domain?: string; secure?: boolean; httpOnly?: boolean; sameSite?: "Strict" | "Lax" | "None" }) {
    let cookieStr = `${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
    if (options?.maxAge !== undefined) cookieStr += `; Max-Age=${options.maxAge}`;
    if (options?.path) cookieStr += `; Path=${options.path}`;
    if (options?.domain) cookieStr += `; Domain=${options.domain}`;
    if (options?.secure) cookieStr += "; Secure";
    if (options?.httpOnly) cookieStr += "; HttpOnly";
    if (options?.sameSite) cookieStr += `; SameSite=${options.sameSite}`;
    const existing = this._headers["Set-Cookie"];
    if (Array.isArray(existing)) {
      existing.push(cookieStr);
    } else if (existing) {
      this._headers["Set-Cookie"] = [existing, cookieStr];
    } else {
      this._headers["Set-Cookie"] = cookieStr;
    }
    return this;
  }

  build() {
    const h = new Headers();
    for (const [key, value] of Object.entries(this._headers)) {
      if (Array.isArray(value)) {
        for (const v of value) h.append(key, v);
      } else if (value !== undefined) {
        h.set(key, value);
      }
    }
    return new Response(this._body, { status: this._status, headers: h });
  }
}

// Shared JSON response headers — safe to reuse across Response instances since
// Bun copies plain-object headers on construction (never mutates the source).
const JSON_RESPONSE_HEADERS = { "Content-Type": "application/json" };
const jsonResponse = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: JSON_RESPONSE_HEADERS });

// HEAD responses keep status/headers but must never send a body.
const stripBody = (res: Response) =>
  new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });

// Write methods — Set avoids the per-request array allocation in executeHandler.
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Normalize any handler/middleware result into a Response.
const toResponse = (res: HandlerResult): Response => {
  if (res instanceof Response) return res;
  if (res instanceof ResponseBuilder) return res.build();
  if (typeof res === "string") return new Response(res);
  if (res instanceof Uint8Array) return new Response(res);
  return jsonResponse(res);
};

// Lazy per-request property that (a) computes on first read and replaces itself
// with a plain value, and (b) accepts direct assignment without throwing in
// strict/ESM mode — the old getter-only defineProperty crashed on middleware
// writing `req.query = ...`.
const lazyProp = <T>(req: any, name: string, compute: () => T) => {
  Object.defineProperty(req, name, {
    configurable: true,
    get() {
      const value = compute();
      Object.defineProperty(req, name, { value, writable: true, configurable: true });
      return value;
    },
    set(value: T) {
      Object.defineProperty(req, name, { value, writable: true, configurable: true });
    },
  });
};

// ─── Cookie helpers ────────────────────────────────────────────────────────
function parseCookies(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  const len = cookieHeader.length;
  let i = 0;
  while (i < len) {
    // skip leading spaces
    while (i < len && cookieHeader.charCodeAt(i) === 32) i++;
    const eqIdx = cookieHeader.indexOf("=", i);
    if (eqIdx === -1) break;
    const semIdx = cookieHeader.indexOf(";", eqIdx);
    const end = semIdx === -1 ? len : semIdx;
    const name = cookieHeader.slice(i, eqIdx).trimEnd();
    const val  = cookieHeader.slice(eqIdx + 1, end).trim();
    if (name) {
      try {
        cookies[decodeURIComponent(name)] = decodeURIComponent(val);
      } catch {
        cookies[name] = val;
      }
    }
    i = end + 1;
  }
  return cookies;
}

// ─── Fast pathname extraction ──────────────────────────────────────────────
// Avoids allocating a full URL object on every request.
// Bun's req.url is always an absolute URL like "http://host/path?query"
// We find the third "/" (end of "http://host") then slice to "?" or end.
function extractPathname(url: string): string {
  // Skip "http://" or "https://"
  const slashSlash = url.indexOf("//");
  if (slashSlash === -1) return "/";
  const pathStart = url.indexOf("/", slashSlash + 2);
  if (pathStart === -1) return "/";
  const qIdx = url.indexOf("?", pathStart);
  return qIdx === -1 ? url.slice(pathStart) : url.slice(pathStart, qIdx);
}

// Extract raw query string without allocating URLSearchParams eagerly
function extractSearch(url: string): string {
  const qIdx = url.indexOf("?");
  return qIdx === -1 ? "" : url.slice(qIdx + 1);
}

// ─── IP detection ──────────────────────────────────────────────────────────
function detectIP(req: Request, trustProxy: boolean): string {
  // Forwarded headers are user-controlled unless a trusted proxy sets them.
  if (trustProxy) {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const comma = forwarded.indexOf(",");
      return comma === -1 ? forwarded.trim() : forwarded.slice(0, comma).trim();
    }
    const real = req.headers.get("x-real-ip")
      ?? req.headers.get("cf-connecting-ip")
      ?? req.headers.get("x-client-ip");
    if (real) return real;
  }
  return (req as any).__socketIP ?? "127.0.0.1";
}

// ─── Zod → JSON Schema converter ────────────────────────────────────────────
// Lightweight recursive converter — covers the common cases without pulling in
// the full zod-to-json-schema package. Duck-types the schema so it works with
// zod v3 and v4 without princejs ever importing zod at runtime — users pass in
// their own zod schemas, so zod stays an optional install.

const ZOD_KIND_MAP: Record<string, string> = {
  ZodString: "string",   ZodNumber: "number",   ZodBoolean: "boolean",  ZodNull: "null",
  ZodLiteral: "literal", ZodEnum: "enum",       ZodArray: "array",      ZodRecord: "record",
  ZodObject: "object",   ZodUnion: "union",     ZodIntersection: "intersection",
  ZodOptional: "optional", ZodNullable: "nullable", ZodDefault: "default",
  ZodDate: "date", ZodBigInt: "bigint", ZodAny: "any", ZodUnknown: "unknown",
};
const OPTIONAL_KINDS = ["optional", "nullable", "default"];

const zodKind = (schema: any): string => {
  const d = schema?._def ?? {};
  const v4d = schema?._zod?.def ?? {};
  const raw: string = d?.typeName ?? d?.type ?? v4d?.type ?? "";
  return ZOD_KIND_MAP[raw] ?? raw;
};

function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const d = (schema as any)._def;
  const kind = zodKind(schema);

  // ── String ───────────────────────────────────────────────────────────────
  if (kind === "string") {
    const s: any = { type: "string" };
    const checks: any[] = d.checks ?? [];
    for (const c of checks) {
      // Zod v3: c.kind + c.value
      if (c.kind === "min")   s.minLength = c.value;
      if (c.kind === "max")   s.maxLength = c.value;
      if (c.kind === "email") s.format = "email";
      if (c.kind === "url")   s.format = "uri";
      if (c.kind === "uuid")  s.format = "uuid";
      if (c.kind === "regex") s.pattern = c.regex?.source ?? c.pattern;
      // Zod v4: all data is inside c._zod.def
      const def = c._zod?.def ?? {};
      if (def.check === "min_length") s.minLength = def.minimum;
      if (def.check === "max_length") s.maxLength = def.maximum;
      if (def.check === "string_format") {
        if (def.format === "email") s.format = "email";
        if (def.format === "url")   s.format = "uri";
        if (def.format === "uuid")  s.format = "uuid";
        if (def.format === "regex") s.pattern = def.pattern;
      }
    }
    return s;
  }

  // ── Number ───────────────────────────────────────────────────────────────
  if (kind === "number") {
    const s: any = { type: "number" };
    const checks: any[] = d.checks ?? [];
    for (const c of checks) {
      // Zod v3: c.kind + c.value
      if (c.kind === "min") s.minimum = c.value ?? c.minimum;
      if (c.kind === "max") s.maximum = c.value ?? c.maximum;
      if (c.kind === "int") s.type = "integer";
      if (c.kind === "multipleOf") s.multipleOf = c.value;
      // Zod v4: all data is inside c._zod.def
      const def = c._zod?.def ?? {};
      if (def.check === "greater_than" || def.check === "greater_than_or_equal") s.minimum = def.value;
      if (def.check === "less_than"    || def.check === "less_than_or_equal")    s.maximum = def.value;
      if (def.check === "number_format" && (def.format === "safeint" || def.format === "int32" || def.format === "int64")) s.type = "integer";
      if (def.check === "multiple_of") s.multipleOf = def.value;
    }
    return s;
  }

  // ── Boolean ──────────────────────────────────────────────────────────────
  if (kind === "boolean") return { type: "boolean" };
  if (kind === "null")    return { type: "null" };

  // ── Literal ──────────────────────────────────────────────────────────────
  if (kind === "literal") {
    const val = d.value ?? d.values?.[0];
    return { enum: [val] };
  }

  // ── Enum ─────────────────────────────────────────────────────────────────
  if (kind === "enum" || kind === "nativeEnum") {
    // v3: _def.values = ["a","b"]  |  v4: _def.entries = {a:"a",b:"b"} or _def.options
    const vals = d.values
      ?? (d.entries ? Object.values(d.entries) : undefined)
      ?? d.options
      ?? [];
    return { type: "string", enum: vals };
  }

  // ── Array ─────────────────────────────────────────────────────────────────
  if (kind === "array") {
    const items = d.element ?? d.type ?? d.items;
    return { type: "array", items: items ? zodToJsonSchema(items) : {} };
  }

  // ── Optional / Nullable ──────────────────────────────────────────────────
  if (kind === "optional" || kind === "nullable") {
    return zodToJsonSchema(d.innerType ?? d.type);
  }

  // ── Default ──────────────────────────────────────────────────────────────
  if (kind === "default") {
    const inner = zodToJsonSchema(d.innerType ?? d.type);
    const dv = d.defaultValue ?? d.default;
    return { ...inner, default: typeof dv === "function" ? dv() : dv };
  }

  // ── Object ───────────────────────────────────────────────────────────────
  if (kind === "object") {
    // v3: shape is a plain object  |  v4: shape may also be a plain object
    const shape: Record<string, z.ZodTypeAny> = d.shape ?? {};
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, val] of Object.entries(shape)) {
      const v = val as z.ZodTypeAny;
      properties[key] = zodToJsonSchema(v);
      if (!OPTIONAL_KINDS.includes(zodKind(v))) required.push(key);
    }
    return { type: "object", properties, ...(required.length ? { required } : {}) };
  }

  // ── Union ─────────────────────────────────────────────────────────────────
  if (kind === "union") {
    return { oneOf: (d.options ?? []).map(zodToJsonSchema) };
  }

  // ── Intersection ──────────────────────────────────────────────────────────
  if (kind === "intersection") {
    return { allOf: [d.left, d.right].map(zodToJsonSchema) };
  }

  // ── Record ────────────────────────────────────────────────────────────────
  if (kind === "record") {
    // v3: _def.valueType                        (two-arg: key schema + value schema)
    // v4: _def.keyType only for single-arg      z.record(ValueSchema) → keyType IS the value schema
    //     _def.keyType + _def.valueType for      z.record(KeySchema, ValueSchema)
    const valueSchema = d.valueType ?? d.valueSchema ?? d.element
      // Zod v4 single-arg: the only schema passed becomes keyType
      ?? (d.keyType && !d.valueType ? d.keyType : undefined);
    return { type: "object", additionalProperties: valueSchema ? zodToJsonSchema(valueSchema) : {} };
  }

  // Fallback
  return {};
}

// Converts a z.ZodObject into OpenAPI query parameter entries
function zodObjectToQueryParams(schema: z.ZodObject<any>): Record<string, unknown>[] {
  const d = (schema as any)._def;
  const shape: Record<string, z.ZodTypeAny> = d.shape ?? {};
  return Object.entries(shape).map(([name, val]) => {
    const v = val as z.ZodTypeAny;
    const isOptional = OPTIONAL_KINDS.includes(zodKind(v));
    return {
      name,
      in: "query",
      required: !isOptional,
      schema: zodToJsonSchema(v),
    };
  });
}

// Merges schema.response into responses, generating a 200 entry if not present.
// Manual responses always win — spread base AFTER the generated 200.
function buildResponses(
  responseSchema?: z.ZodTypeAny,
  existingResponses?: Record<string, unknown>
): Record<string, unknown> {
  const base = existingResponses ?? {};
  if (!responseSchema) return Object.keys(base).length ? base : { 200: { description: "OK" } };
  return {
    200: {
      description: "OK",
      content: {
        "application/json": {
          schema: zodToJsonSchema(responseSchema),
        },
      },
    },
    ...base,
  };
}

// Import validate from a Node-free module — used to auto-wire body validation
import { validate } from "./validate";

// ─── RouteOperation type ─────────────────────────────────────────────────────

export interface RouteSchema {
  /** Zod schema for the request body — auto-wires validate() middleware */
  body?: z.ZodTypeAny;
  /** Zod schema for query parameters — written into the OpenAPI spec */
  query?: z.ZodObject<any>;
  params?: z.ZodObject<any>;
  /** Zod schema for the response body — written into the OpenAPI spec */
  response?: z.ZodTypeAny;
}

export type Infer<T> = T extends z.ZodTypeAny ? z.infer<T> : unknown;

export type InferBody<S extends RouteSchema> =
  S["body"] extends z.ZodTypeAny ? z.infer<S["body"]> : unknown;

export type InferQuery<S extends RouteSchema> =
  S["query"] extends z.ZodTypeAny ? z.infer<S["query"]> : URLSearchParams;

export type InferParams<S extends RouteSchema> =
  S["params"] extends z.ZodTypeAny ? z.infer<S["params"]> : Record<string, string>;

export type InferResponse<S extends RouteSchema> =
  S["response"] extends z.ZodTypeAny ? z.infer<S["response"]> : unknown;

export type SchemaRequest<S extends RouteSchema = {}> = Request &
  PrinceRequestExtras & {
    parsedBody: InferBody<S>;
    query: InferQuery<S>;
    params: InferParams<S>;
  };

export type SchemaHandlerResult<S extends RouteSchema> =
  S["response"] extends z.ZodTypeAny ? z.infer<S["response"]> | Response : HandlerResult;

export type SchemaHandler<S extends RouteSchema = {}> = (
  req: SchemaRequest<S>
) => SchemaHandlerResult<S> | Promise<SchemaHandlerResult<S>>;

export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export interface TypedRouteOptions<S extends RouteSchema = RouteSchema> {
  schema: S;
}

export interface RouteOperation<S extends RouteSchema = RouteSchema> {
  summary?: string;
  description?: string;
  tags?: string[];
  /** Attach Zod schemas to auto-generate request/response models in Scalar */
  schema?: S;
  responses?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpenAPIRouter extends OpenAPIBuilder {
  route<S extends RouteSchema>(
    method: string,
    path: string,
    operation: RouteOperation<S>,
    ...args: [...Middleware[], SchemaHandler<S>]
  ): OpenAPIRouter;
}

const validationResponse = (
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>
): Response =>
  new Response(
    JSON.stringify({
      error: "Validation failed",
      details: issues.map((e) => ({
        path: e.path.join("."),
        message: e.message,
      })),
    }),
    {
      status: 400,
      headers: { "Content-Type": "application/json" },
    }
  );

const isRouteOptions = (value: unknown): value is TypedRouteOptions<RouteSchema> =>
  typeof value === "object" && value !== null && "schema" in value;

// guard() — apply body validation to a group of routes.
// Use as shared middleware in app.group():
//   app.group("/users", guard({ body: userSchema }), (r) => { ... })
// or standalone:
//   app.post("/users", guard({ body: userSchema }), handler)
export function guard(schema: { body?: z.ZodTypeAny }): Middleware {
  if (!schema.body) return (_req, next) => next();
  return validate(schema.body) as unknown as Middleware;
}

// GroupRouter — returned by app.group(), scoped to the prefix
export interface GroupRouter {
  get(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  get<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  post(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  post<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  put(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  put<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  patch(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  patch<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  delete(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  delete<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  options(path: string, ...args: [...Middleware[], RouteHandler]): GroupRouter;
  options<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
  route(method: string, path: string, ...args: (RouteHandler | Middleware)[]): GroupRouter;
  route<S extends RouteSchema>(method: RouteMethod, path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): GroupRouter;
}

export class Prince {
  private rawRoutes: RouteEntry[] = [];
  private middlewares: Middleware[] = [];
  private errorHandler?: (err: any, req: PrinceRequest) => Response;
  private notFoundHandler?: (req: PrinceRequest) => HandlerResult;
  private wsRoutes: Record<string, WebSocketHandler> = {};
  private router: RadixNode | null = null;
  private staticRoutes: Map<string, RouteHandler> = new Map();
  private staticMiddlewares: Map<string, Middleware[]> = new Map();
  // Pre-composed [globalMiddlewares..., routeMiddlewares...] stored at registration time
  private staticComposed: Map<string, Middleware[]> = new Map();
  // O(1) 405 detection: pathname → methods registered statically at that path
  private staticAllowed: Map<string, Set<string>> = new Map();
  private static readonly ROUTE_CACHE_MAX = 5000;
  private static readonly NOT_FOUND_CACHE_MAX = 1000;
  private routeCache = new Map<string, { 
    handler: RouteHandler; 
    params: Record<string, string>;
    middlewares: Middleware[];
    allowedMethods?: string[];
  }>();
  // Negative route cache: repeated misses (scanners, bots) skip the trie walk.
  private notFoundCache = new Map<string, true>();
  
  // Lifecycle hooks
  private onRequestHooks: OnRequest[] = [];
  private onBeforeHandleHooks: OnBeforeHandle[] = [];
  private onAfterHandleHooks: OnAfterHandle[] = [];
  private onErrorHooks: OnError[] = [];

  // trustProxy defaults to false: X-Forwarded-For is client-controlled, so
  // trusting it by default lets attackers spoof req.ip and bypass IP-based
  // middleware. Pass prince(false, true) only when running behind a proxy you
  // control that overwrites those headers.
  //
  // maxBodySize caps JSON/form bodies read by the core (10 MB default).
  constructor(
    private devMode = false,
    private trustProxy = false,
    private maxBodySize = 10 * 1024 * 1024
  ) {}

  // Lazy request helpers — parsed only if the handler actually reads them.
  private installRequestProps(req: PrinceRequest, search: string) {
    lazyProp(req, "query", () => new URLSearchParams(search));
    lazyProp<Record<string, string>>(req, "cookies", () =>
      parseCookies(req.headers.get("cookie") ?? "")
    );
    lazyProp<string>(req, "ip", () => detectIP(req, this.trustProxy));
  }

  use(mw: Middleware) {
    this.middlewares.push(mw);
    // Invalidate caches — lazy composition in findRoute/matchRoute must pick up the new global
    this.routeCache.clear();
    this.notFoundCache.clear();
    this.staticComposed.clear();
    this.router = null; // force trie rebuild so composedMiddlewares are re-baked at listen()
    return this;
  }

  /**
   * Lightweight plugin system: allows sharing bundles of routes/middleware.
   *
   * @example
   * const usersPlugin: PrincePlugin<{ prefix?: string }> = (app, opts) => {
   *   const base = opts?.prefix ?? "";
   *   app.get(`${base}/users`, () => [{ id: 1 }]);
   * };
   *
   * app.plugin(usersPlugin, { prefix: "/api" });
   */
  plugin<TOptions = any>(plugin: PrincePlugin<TOptions>, options?: TOptions) {
    // Plugin can synchronously register routes/middleware.
    // If it returns a Promise, it should handle its own async work internally.
    void plugin(this, options as TOptions);
    return this;
  }

  error(fn: (err: any, req: PrinceRequest) => Response) {
    this.errorHandler = fn;
    return this;
  }

  /**
   * Custom 404 handler — runs when no route matches. Same return rules as a
   * route handler (objects become JSON, strings become text).
   *
   * @example
   * app.notFound(() => ({ error: "Nothing here" }));
   */
  notFound(handler: (req: PrinceRequest) => HandlerResult) {
    this.notFoundHandler = handler;
    this.notFoundCache.clear();
    return this;
  }

  onRequest(hook: OnRequest) {
    this.onRequestHooks.push(hook);
    return this;
  }

  onBeforeHandle(hook: OnBeforeHandle) {
    this.onBeforeHandleHooks.push(hook);
    return this;
  }

  onAfterHandle(hook: OnAfterHandle) {
    this.onAfterHandleHooks.push(hook);
    return this;
  }

  onError(hook: OnError) {
    this.onErrorHooks.push(hook);
    return this;
  }

  json(data: any, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: JSON_RESPONSE_HEADERS });
  }

  response() {
    return new ResponseBuilder();
  }

  // ROUTING API - with optional route-level middleware
  get(path: string, ...args: [...Middleware[], RouteHandler]): this;
  get<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  get(path: string, ...args: any[]): this { return this.addWithSchema("GET", path, args); }

  post(path: string, ...args: [...Middleware[], RouteHandler]): this;
  post<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  post(path: string, ...args: any[]): this { return this.addWithSchema("POST", path, args); }

  put(path: string, ...args: [...Middleware[], RouteHandler]): this;
  put<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  put(path: string, ...args: any[]): this { return this.addWithSchema("PUT", path, args); }

  delete(path: string, ...args: [...Middleware[], RouteHandler]): this;
  delete<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  delete(path: string, ...args: any[]): this { return this.addWithSchema("DELETE", path, args); }

  patch(path: string, ...args: [...Middleware[], RouteHandler]): this;
  patch<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  patch(path: string, ...args: any[]): this { return this.addWithSchema("PATCH", path, args); }

  options(path: string, ...args: [...Middleware[], RouteHandler]): this;
  options<S extends RouteSchema>(path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  options(path: string, ...args: any[]): this { return this.addWithSchema("OPTIONS", path, args); }

  route(method: string, path: string, ...args: [...Middleware[], RouteHandler]): this;
  route<S extends RouteSchema>(method: RouteMethod, path: string, options: TypedRouteOptions<S>, ...args: [...Middleware[], SchemaHandler<S>]): this;
  route(method: string, path: string, ...args: any[]): this { return this.addWithSchema(method, path, args); }

  /**
   * Group routes under a shared prefix and optional shared middleware.
   * Zero cost at request time — just prefixes paths at registration.
   *
   * @example
   * app.group("/api", (r) => {
   *   r.get("/users", () => ({ users: [] }));        // → GET /api/users
   *   r.post("/users", (req) => req.parsedBody);      // → POST /api/users
   * });
   *
   * // With shared middleware
   * app.group("/admin", auth(), (r) => {
   *   r.get("/stats", () => ({ ok: true }));          // → GET /admin/stats
   * });
   */
  group(prefix: string, ...args: [...Middleware[], (router: GroupRouter) => void]): this {
    const cb = args[args.length - 1] as (router: GroupRouter) => void;
    const sharedMw = args.slice(0, -1) as Middleware[];
    if (!prefix.startsWith("/")) prefix = "/" + prefix;
    if (prefix.endsWith("/")) prefix = prefix.slice(0, -1);

    const self = this;
    // GroupRouter wraps each method call to prepend the prefix and shared mw
    const router: GroupRouter = {
      get:     (p: string, ...a: any[]) => { self.addWithSchema("GET",     prefix + p, a, sharedMw); return router; },
      post:    (p: string, ...a: any[]) => { self.addWithSchema("POST",    prefix + p, a, sharedMw); return router; },
      put:     (p: string, ...a: any[]) => { self.addWithSchema("PUT",     prefix + p, a, sharedMw); return router; },
      patch:   (p: string, ...a: any[]) => { self.addWithSchema("PATCH",   prefix + p, a, sharedMw); return router; },
      delete:  (p: string, ...a: any[]) => { self.addWithSchema("DELETE",  prefix + p, a, sharedMw); return router; },
      options: (p: string, ...a: any[]) => { self.addWithSchema("OPTIONS", prefix + p, a, sharedMw); return router; },
      route:   (method: string, p: string, ...a: any[]) => { self.addWithSchema(method, prefix + p, a, sharedMw); return router; },
    };
    cb(router);
    return this;
  }

  ws(path: string, handlers: WebSocketHandler) {
    this.wsRoutes[path] = handlers;
    return this;
  }

  private addWithSchema(method: string, path: string, args: any[], prefix: Middleware[] = []) {
    const [first, ...rest] = args;

    if (!isRouteOptions(first)) {
      return this.add(method, path, [...prefix, ...args] as (RouteHandler | Middleware)[]);
    }

    const handler = rest[rest.length - 1];
    if (typeof handler !== "function") {
      throw new Error(`route() requires a handler for ${method.toUpperCase()} ${path}`);
    }

    const middlewares = rest.slice(0, -1) as Middleware[];
    return this.add(method, path, [
      ...prefix,
      ...middlewares,
      this.wrapSchemaHandler(first.schema, handler as SchemaHandler<RouteSchema>),
    ]);
  }

  private wrapSchemaHandler<S extends RouteSchema>(
    schema: S | undefined,
    handler: SchemaHandler<S>
  ): RouteHandler {
    if (!schema) return handler as unknown as RouteHandler;

    return async (req) => {
      if (schema.body) {
        const result = schema.body.safeParse(req.parsedBody);
        if (!result.success) return validationResponse(result.error.issues);
        req.parsedBody = result.data;
        Object.defineProperty(req, "body", {
          value: result.data,
          writable: true,
          configurable: true,
        });
      }

      if (schema.query) {
        const raw = Object.fromEntries(new URL(req.url).searchParams);
        const result = schema.query.safeParse(raw);
        if (!result.success) return validationResponse(result.error.issues);
        (req as any).query = result.data;
      }

      if (schema.params) {
        const result = schema.params.safeParse(req.params ?? {});
        if (!result.success) return validationResponse(result.error.issues);
        req.params = result.data as Record<string, string>;
      }

      return handler(req as SchemaRequest<S>) as unknown as HandlerResult;
    };
  }

  private add(method: string, path: string, args: (RouteHandler | Middleware)[]) {
    if (!path.startsWith("/")) path = "/" + path;
    if (path !== "/" && path.endsWith("/")) path = path.slice(0, -1);
    const parts = path === "/" ? [""] : path.split("/").slice(1);
    
    // Last arg is always the handler, rest are middleware
    const handler = args[args.length - 1] as RouteHandler;
    const middlewares = args.slice(0, -1) as Middleware[];
    
    this.rawRoutes.push({ method, path, parts, handler, middlewares });
    
    // Cache static routes
    const isStaticRoute = !parts.some(part => 
      part.includes(':') || part.includes('*') || part.includes('(')
    );
    
    if (isStaticRoute) {
      const staticKey = `${method}:${path}`;
      this.staticRoutes.set(staticKey, handler);
      if (middlewares.length > 0) {
        this.staticMiddlewares.set(staticKey, middlewares);
      }
      let methods = this.staticAllowed.get(path);
      if (!methods) { methods = new Set(); this.staticAllowed.set(path, methods); }
      methods.add(method);
      if (method === "GET") methods.add("HEAD");
    }
    
    this.routeCache.clear();
    this.notFoundCache.clear();
    this.router = null;
    return this;
  }

  private buildRouter(): RadixNode {
    if (this.router) return this.router;

    const root: RadixNode = {
      pattern: '',
      handlers: {},
      middlewares: {},
      composedMiddlewares: {},
      allowedMethods: new Set(),
      children: []
    };

    for (const route of this.rawRoutes) {
      if (this.staticRoutes.has(`${route.method}:${route.path}`)) {
        continue;
      }
      this.insertRoute(root, route);
    }

    this.router = root;
    return root;
  }

  private insertRoute(node: RadixNode, route: RouteEntry) {
    let currentNode = node;
    
    for (let i = 0; i < route.parts.length; i++) {
      const part = route.parts[i];
      let found = false;

      for (const child of currentNode.children) {
        if (child.pattern === part) {
          currentNode = child;
          found = true;
          break;
        }
      }

      if (!found) {
        const newNode: RadixNode = {
          pattern: part,
          handlers: {},
          middlewares: {},
          composedMiddlewares: {},
          allowedMethods: new Set(),
          children: []
        };

        if (part.startsWith(':')) {
          newNode.paramName = part.slice(1);
        } else if (part === '*') {
          newNode.isWildcard = true;
        } else if (part === '**') {
          newNode.isCatchAll = true;
        }

        currentNode.children.push(newNode);
        currentNode = newNode;
      }
    }

    currentNode.handlers[route.method] = route.handler;
    currentNode.allowedMethods.add(route.method);
    if (route.method === "GET") currentNode.allowedMethods.add("HEAD");
    // Pre-compose: global middlewares are not yet known at build time for dynamic
    // routes (they're composed in buildRouter after all routes are inserted).
    // We store route-level middlewares here; final composition happens in
    // composeRouterMiddlewares() called from listen().
    if (route.middlewares.length > 0) {
      currentNode.middlewares[route.method] = route.middlewares;
    }
  }

  // Compose [globals..., routeMW...] for a single method on demand.
  // Used as fallback when composeRouterMiddlewares() has not been called (e.g. in tests).
  private composeMW(routeMW: Middleware[]): Middleware[] {
    if (this.middlewares.length === 0) return routeMW;
    if (routeMW.length === 0) return this.middlewares;
    return [...this.middlewares, ...routeMW];
  }

  // Bounded LRU insert for routeCache. Without a cap, every unique dynamic URL
  // (e.g. /items/1, /items/2, ...) would be cached forever → memory leak.
  private cacheRoute(key: string, value: any) {
    if (this.routeCache.size >= Prince.ROUTE_CACHE_MAX) {
      const oldest = this.routeCache.keys().next().value;
      if (oldest !== undefined) this.routeCache.delete(oldest);
    }
    this.routeCache.set(key, value);
  }

  private rememberNotFound(key: string) {
    if (this.notFoundCache.size >= Prince.NOT_FOUND_CACHE_MAX) {
      const oldest = this.notFoundCache.keys().next().value;
      if (oldest !== undefined) this.notFoundCache.delete(oldest);
    }
    this.notFoundCache.set(key, true);
  }

  private findRoute(method: string, pathname: string): { 
    handler: RouteHandler; 
    params: Record<string, string>;
    middlewares: Middleware[];
    allowedMethods?: string[];
  } | null {
    const cacheKey = `${method}:${pathname}`;

    if (this.notFoundCache.has(cacheKey)) return null;

    if (this.routeCache.has(cacheKey)) {
      const hit = this.routeCache.get(cacheKey)!;
      // Refresh recency so the least-recently-used entry is evicted first.
      this.routeCache.delete(cacheKey);
      this.routeCache.set(cacheKey, hit);
      return hit;
    }

    // Static route — one O(1) lookup covers both the hit and the 405 case.
    const allowed = this.staticAllowed.get(pathname);
    if (allowed) {
      if (allowed.has(method)) {
        const staticHandler = this.staticRoutes.get(cacheKey)!;
        // Use pre-baked composed array if available (post-listen), otherwise compose now
        const composed = this.staticComposed.get(cacheKey)
          ?? this.composeMW(this.staticMiddlewares.get(cacheKey) ?? []);
        const result = { handler: staticHandler, params: {}, middlewares: composed };
        this.cacheRoute(cacheKey, result);
        return result;
      }
      // Path exists but this method isn't registered on it → 405
      const r = { handler: null as any, params: {}, middlewares: [], allowedMethods: [...allowed] };
      this.cacheRoute(cacheKey, r);
      return r;
    }

    // Radix tree lookup — 405 detected inside matchRoute via allowedMethods
    const segments = pathname === "/" ? [""] : pathname.split("/").slice(1);
    const result = this.matchRoute(this.buildRouter(), segments, method);

    if (!result) {
      this.rememberNotFound(cacheKey);
      return null;
    }
    this.cacheRoute(cacheKey, result);
    return result;
  }

  // Walk the finished trie and bake composed middleware arrays into every node.
  // Called once from listen() after all routes are registered.
  private composeRouterMiddlewares(node: RadixNode) {
    for (const method of Object.keys(node.handlers)) {
      const routeMW = node.middlewares[method] ?? [];
      node.composedMiddlewares[method] =
        this.middlewares.length === 0 ? routeMW
        : routeMW.length === 0 ? this.middlewares
        : [...this.middlewares, ...routeMW];
    }
    for (const child of node.children) {
      this.composeRouterMiddlewares(child);
    }
  }

  // Same for static routes — compose once at listen() time.
  private composeStaticMiddlewares() {
    this.staticComposed.clear();
    for (const [key, handler] of this.staticRoutes) {
      const routeMW = this.staticMiddlewares.get(key) ?? [];
      this.staticComposed.set(
        key,
        this.middlewares.length === 0 ? routeMW
        : routeMW.length === 0 ? this.middlewares
        : [...this.middlewares, ...routeMW]
      );
    }
  }


  private matchRoute(node: RadixNode, segments: string[], method: string, params: Record<string, string> = {}, index = 0): { handler: RouteHandler; params: Record<string, string>; middlewares: Middleware[]; allowedMethods?: string[] } | null {
    // Remember a 405 candidate but keep searching sibling branches. A static
    // path or param can match the URL while a different branch has the handler
    // for this method (e.g. GET /users/new vs POST /users/:id).
    let fallback: { handler: RouteHandler; params: Record<string, string>; middlewares: Middleware[]; allowedMethods?: string[] } | null = null;

    if (index === segments.length) {
      const handler = node.handlers[method];
      if (typeof handler === "function") {
        // Use pre-baked composed array if available, else compose lazily
        const middlewares = node.composedMiddlewares[method]
          ?? this.composeMW(node.middlewares[method] ?? []);
        // Snapshot params: the caller restores its own mutable copy after
        // backtracking, which would otherwise strip params from this result.
        return { handler, params: { ...params }, middlewares };
      }
      // Path matched but wrong method — surface allowed methods for 405
      if (node.allowedMethods.size > 0) {
        return { handler: null as any, params: { ...params }, middlewares: [], allowedMethods: [...node.allowedMethods] };
      }
      return null;
    }

    const segment = segments[index];

    for (const child of node.children) {
      if (!child.paramName && !child.isWildcard && !child.isCatchAll) {
        if (child.pattern === segment) {
          const result = this.matchRoute(child, segments, method, params, index + 1);
          if (result?.handler) return result;
          if (result) fallback ??= result;
        }
      }
    }

    for (const child of node.children) {
      if (child.paramName) {
        const saved = params[child.paramName];
        let decoded: string;
        try { decoded = decodeURIComponent(segment); } catch { decoded = segment; }
        // Encoded slashes/backslashes or NUL would let one segment masquerade
        // as several (route confusion) — treat them as an ordinary miss.
        if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) continue;
        params[child.paramName] = decoded;
        const result = this.matchRoute(child, segments, method, params, index + 1);
        if (saved === undefined) delete params[child.paramName];
        else params[child.paramName] = saved;
        if (result?.handler) return result;
        if (result) fallback ??= result;
      }
    }

    for (const child of node.children) {
      if (child.isWildcard) {
        const result = this.matchRoute(child, segments, method, params, index + 1);
        if (result?.handler) return result;
        if (result) fallback ??= result;
      }
    }

    for (const child of node.children) {
      if (child.isCatchAll) {
        // Capture the remaining URL as params["*"], e.g. /files/** on
        // /files/css/main.css → { "*": "css/main.css" }.
        const saved = params["*"];
        const rawTail = segments.slice(index).join("/");
        try {
          params["*"] = rawTail === "" ? "" : rawTail.split("/").map(s => decodeURIComponent(s)).join("/");
        } catch {
          params["*"] = rawTail;
        }

        const handler = child.handlers[method];
        if (typeof handler === "function") {
          const middlewares = child.composedMiddlewares[method]
            ?? this.composeMW(child.middlewares[method] ?? []);
          return { handler, params: { ...params }, middlewares };
        }
        if (child.allowedMethods.size > 0) {
          fallback ??= { handler: null as any, params: { ...params }, middlewares: [], allowedMethods: [...child.allowedMethods] };
        }

        if (saved === undefined) delete params["*"];
        else params["*"] = saved;
      }
    }

    return fallback;
  }

  // Read a text body while enforcing maxBodySize, including chunked requests
  // that omit Content-Length. Rejecting early prevents an unbounded buffer.
  private async readCappedText(req: Request): Promise<string> {
    const tooLarge = () =>
      Object.assign(new Error("Payload Too Large"), { status: 413 });

    const declared = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > this.maxBodySize) throw tooLarge();

    if (!req.body) return "";

    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxBodySize) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }

    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(buf);
  }

  // Returns whether a body was present and its parsed value. A dedicated flag is
  // needed because JSON `false` / `0` / `""` / `null` are valid bodies but falsy.
  private async parseBody(req: Request): Promise<{ present: boolean; value?: any; error?: unknown }> {
    const ct = req.headers.get("content-type") || "";

    if (ct.includes("application/json")) {
      const text = await this.readCappedText(req);
      if (text === "") return { present: false };
      try {
        return { present: true, value: JSON.parse(text) };
      } catch {
        // Deferred so middleware like limit() can still reject (e.g. 413)
        // before the bad JSON becomes a 400.
        return { present: false, error: Object.assign(new Error("Invalid JSON"), { status: 400 }) };
      }
    }

    if (ct.includes("application/x-www-form-urlencoded")) {
      const text = await this.readCappedText(req);
      return text
        ? { present: true, value: Object.fromEntries(new URLSearchParams(text)) }
        : { present: false };
    }

    // Do NOT consume multipart/form-data here — handlers like upload()
    // need to call req.formData() themselves on the unconsumed stream.
    if (ct.startsWith("multipart/form-data")) {
      return { present: false };
    }

    if (ct.startsWith("text/")) {
      const text = await this.readCappedText(req);
      return text ? { present: true, value: text } : { present: false };
    }

    return { present: false };
  }

  private async executeHandler(
    req: PrinceRequest, 
    handler: RouteHandler, 
    params: Record<string, string>, 
    search: string,
    routeMiddlewares: Middleware[],
    method: string,
    pathname: string
  ): Promise<Response> {
    // Clone so middleware/handlers mutating req.params can't corrupt the cached copy.
    req.params = { ...params };

    // Call onBeforeHandle hooks
    for (const hook of this.onBeforeHandleHooks) {
      await hook(req, pathname, method);
    }

    // routeMiddlewares is already composed ([globals..., routeMW...]) — no spread needed
    const allMiddlewares = routeMiddlewares;

    // Run the handler at most once per request. A middleware that calls next()
    // without returning its result would otherwise fall through and run it again.
    let handled: Promise<Response> | undefined;
    const runHandler = () => (handled ??= (async () => {
      // Parse the body only after middleware has had a chance to run, so
      // limit()/auth() can reject before we buffer a large payload. `present`
      // distinguishes "no body" from falsy payloads like false, 0, "", null.
      if (WRITE_METHODS.has(req.method) && req.parsedBody === undefined) {
        const { present, value, error } = await this.parseBody(req);
        if (present) req.parsedBody = value;
        if (error) throw error;
      }
      return toResponse(await handler(req));
    })());

    let response: Response;
    if (allMiddlewares.length === 0) {
      // Fast path — no middleware: avoid the `next` closure entirely.
      response = await runHandler();
    } else {
      let i = 0;
      const next = async (): Promise<Response> => {
        while (i < allMiddlewares.length) {
          const result = await allMiddlewares[i++](req, next);
          if (result instanceof Response) return result;
        }
        return runHandler();
      };

      response = await next();
    }

    // Call onAfterHandle hooks — only clone if there are hooks registered
    if (this.onAfterHandleHooks.length > 0) {
      for (const hook of this.onAfterHandleHooks) {
        await hook(req, response, pathname, method);
      }
    }

    return response;
  }

async handleFetch(req: Request, pathname?: string): Promise<Response> {
    const rawUrl = req.url;
    const pn = pathname ?? extractPathname(rawUrl);
    const r = req as PrinceRequest;
    const method = req.method;
    const search = extractSearch(rawUrl);

    // Install lazy request helpers before anything runs so 404/405 middleware
    // see the same req.query / req.cookies / req.ip as matched routes.
    this.installRequestProps(r, search);

    // Call onRequest hooks
    for (const hook of this.onRequestHooks) {
      await hook(r);
    }

    // HEAD is served by the GET handler; the body is stripped on the way out.
    const routeMethod = method === "HEAD" ? "GET" : method;
    const routeMatch = this.findRoute(routeMethod, pn);
    const finish = method === "HEAD" ? stripBody : (res: Response) => res;

    if (!routeMatch) {
      // Trailing-slash redirect only runs when trimTrailingSlash() was registered.
      const trim = (this as any).middlewares.find((m: any) => m.__trimTrailingSlash);
      if (trim && pn.length > 1 && pn.endsWith("/")) {
        const trimmed = pn.slice(0, -1) + (search ? `?${search}` : "");
        return finish(new Response(null, { status: trim.__trimTrailingSlash, headers: { Location: trimmed } }));
      }

      const notFound = async (): Promise<Response> => {
        if (this.notFoundHandler) {
          const res = await this.notFoundHandler(r);
          if (res instanceof Response) return res;
          if (typeof res === "string") return new Response(res, { status: 404 });
          if (res instanceof Uint8Array) return new Response(res, { status: 404 });
          return this.json(res, 404);
        }
        return this.json({ error: "Not Found" }, 404);
      };

      return finish(await this.runGlobalMiddlewares(r, notFound));
    }

    if (routeMatch.allowedMethods && !routeMatch.handler) {
      const allow = routeMatch.allowedMethods.includes("GET") && !routeMatch.allowedMethods.includes("HEAD")
        ? [...routeMatch.allowedMethods, "HEAD"]
        : routeMatch.allowedMethods;

      const notAllowed = async (): Promise<Response> =>
        new Response(
          JSON.stringify({ error: "Method Not Allowed" }),
          {
            status: 405,
            headers: {
              'Allow': allow.join(', '),
              'Content-Type': 'application/json',
            },
          }
        );

      // Run global middleware too so CORS/etc. can short-circuit (preflight).
      return finish(await this.runGlobalMiddlewares(r, notAllowed));
    }

    const response = await this.executeHandler(
      r, routeMatch.handler, routeMatch.params, search, routeMatch.middlewares, routeMethod, pn
    );
    return finish(response);
  }

  // Runs global middleware with a terminal response producer. Used for 404/405
  // so middleware like cors(), logger(), requestId() still apply.
  private async runGlobalMiddlewares(
    req: PrinceRequest,
    terminal: () => Promise<Response>
  ): Promise<Response> {
    if (this.middlewares.length === 0) return terminal();
    let i = 0;
    const next = async (): Promise<Response> => {
      while (i < this.middlewares.length) {
        const result = await this.middlewares[i++](req, next);
        if (result instanceof Response) return result;
      }
      return terminal();
    };
    return next();
  }

  // Internal dispatch: Bun.serve's fetch callback passes (request, server), so
  // the public fetch() must stay single-arg. _serve reuses a pre-extracted
  // pathname in both the handler and the error fallback.
  private async _serve(req: Request, pathname: string): Promise<Response> {
    const method = req.method;
    const finish = method === "HEAD" ? stripBody : (res: Response) => res;

    try {
      return await this.handleFetch(req, pathname);
    } catch (err) {
      // Call onError hooks
      for (const hook of this.onErrorHooks) {
        await hook(err, req as PrinceRequest, pathname, method);
      }

      // Tagged errors (e.g. invalid JSON → 400) map to their status.
      const status = (err as any)?.status;
      if (typeof status === "number" && status >= 400 && status < 600) {
        return finish(this.json({ error: (err as Error).message }, status));
      }

      if (this.errorHandler) return finish(this.errorHandler(err, req as PrinceRequest));
      if (this.devMode) {
        const e = err as Error;
        console.error("Error:", err);
        return finish(this.json({ error: String(err), stack: e.stack }, 500));
      }
      return finish(this.json({ error: "Internal Server Error" }, 500));
    }
  }

  async fetch(req: Request): Promise<Response> {
    return this._serve(req, extractPathname(req.url));
  }

  openapi(
    info: { title: string; version: string },
    docsPath = "/docs",
    scalarOptions: ScalarOptions = {}
  ): OpenAPIRouter {
    const builder = buildOpenAPI(info);

    // Convert Prince path params (:id) to OpenAPI format ({id})
    const toOpenAPIPath = (p: string) => p.replace(/:([^/]+)/g, "{$1}");

    // Serve Scalar UI
    this.get(docsPath, (req: PrinceRequest) => {
      return new Response(
        renderScalarHtml(builder.spec, scalarOptions),
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    });

    // Serve raw spec JSON
    const jsonPath = docsPath.replace(/\/$/, "") + ".json";
    this.get(jsonPath, (_req: PrinceRequest) =>
      new Response(JSON.stringify(builder.spec, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      })
    );

    // Augment builder with a schema-aware route() method that syncs both sides
    const self = this;
    (builder as any).route = function <S extends RouteSchema>(
      method: string,
      path: string,
      operation: RouteOperation<S>,
      ...args: [...Middleware[], SchemaHandler<S>]
    ) {
      if (typeof args[args.length - 1] !== "function") {
        throw new Error(`openapi().route() requires a handler for ${method.toUpperCase()} ${path}`);
      }
      const m = method.toUpperCase();
      const { schema, responses: manualResponses, ...operationRest } = operation;
      const handler = args[args.length - 1] as SchemaHandler<S>;
      const middlewares = args.slice(0, -1) as Middleware[];

      self.add(m, path, [
        ...middlewares,
        self.wrapSchemaHandler(schema, handler),
      ]);

      // --- 2. Build OpenAPI spec entry ---
      const oaPath = toOpenAPIPath(path);
      if (!builder.spec.paths[oaPath]) builder.spec.paths[oaPath] = {};

      // Path params from :id style segments
      const pathParams = [...path.matchAll(/:([^/]+)/g)].map(([, name]) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string" },
      }));

      // Query params from schema.query Zod object
      const queryParams = schema?.query
        ? zodObjectToQueryParams(schema.query)
        : [];

      // Request body from schema.body
      const requestBody = schema?.body
        ? {
            required: true,
            content: {
              "application/json": {
                schema: zodToJsonSchema(schema.body),
              },
            },
          }
        : undefined;

      // Responses — merge schema.response with any manually-defined responses
      const responses = buildResponses(schema?.response, manualResponses as any);

      (builder.spec.paths[oaPath] as any)[m.toLowerCase()] = {
        parameters: [...pathParams, ...queryParams],
        ...(requestBody ? { requestBody } : {}),
        responses,
        ...operationRest,
      };

      return builder;
    };

    return builder as any;
  }

  listen(port = 3000) {
    const self = this;

    // ── Pre-compile everything at startup so the hot path is allocation-free ──
    const router = this.buildRouter();
    this.composeRouterMiddlewares(router);
    this.composeStaticMiddlewares();

    if (typeof (globalThis as any).Bun === "undefined") {
      throw new Error(
        "princejs: listen() requires the Bun runtime (Bun.serve). " +
        "Use the node/vercel/cloudflare/deno adapters instead, or run under bun."
      );
    }

    // ── WebSocket rooms ────────────────────────────────────────────────────
    // Zero overhead until a socket actually calls join()/broadcast(). Rooms
    // are only created on demand; plain ws handlers never touch this map.
    const rooms = new Map<string, Set<any>>();

    const decorate = (ws: any) => {
      const myRooms = new Set<string>();
      ws.__princeRooms = myRooms;
      ws.join = (room: string) => {
        let set = rooms.get(room);
        if (!set) { set = new Set(); rooms.set(room, set); }
        set.add(ws);
        myRooms.add(room);
        return ws;
      };
      ws.leave = (room: string) => {
        const set = rooms.get(room);
        if (set) {
          set.delete(ws);
          if (set.size === 0) rooms.delete(room);
        }
        myRooms.delete(room);
        return ws;
      };
      ws.broadcast = (room: string, data: any) => {
        const set = rooms.get(room);
        if (!set) return;
        const payload = typeof data === "string" ? data : JSON.stringify(data);
        for (const peer of set) if (peer !== ws) peer.send(payload);
      };
      ws.broadcastAll = (data: any) => {
        const payload = typeof data === "string" ? data : JSON.stringify(data);
        const seen = new Set<any>();
        for (const set of rooms.values()) {
          for (const peer of set) if (peer !== ws && !seen.has(peer)) { seen.add(peer); peer.send(payload); }
        }
      };
      ws.roomSize = (room: string) => rooms.get(room)?.size ?? 0;
      return ws;
    };

    const leaveAllRooms = (ws: any) => {
      if (!ws?.__princeRooms) return;
      for (const room of ws.__princeRooms) {
        const set = rooms.get(room);
        if (set) {
          set.delete(ws);
          if (set.size === 0) rooms.delete(room);
        }
      }
      ws.__princeRooms.clear();
    };

    const server = Bun.serve({
      port,
      fetch: (req, server) => {
        // Use fast path extract — avoids new URL() for the WS check
        const pathname = extractPathname(req.url);
        // Real socket IP — only used for req.ip when trustProxy is disabled.
        (req as any).__socketIP = server.requestIP(req)?.address;

        if (self.wsRoutes[pathname] && server.upgrade(req, {
          data: { path: pathname }
        } as any)) {
          return;
        }
        
        return self._serve(req, pathname);
      },
      websocket: {
        open(ws) {
          decorate(ws);
          const path = (ws.data as any)?.path;
          if (path && self.wsRoutes[path]?.open) {
            self.wsRoutes[path].open!(ws);
          }
        },
        message(ws, message) {
          const path = (ws.data as any)?.path;
          if (path && self.wsRoutes[path]?.message) {
            self.wsRoutes[path].message!(ws, message);
          }
        },
        close(ws, code, reason) {
          leaveAllRooms(ws);
          const path = (ws.data as any)?.path;
          if (path && self.wsRoutes[path]?.close) {
            self.wsRoutes[path].close!(ws, code, reason);
          }
        },
        drain(ws) {
          const path = (ws.data as any)?.path;
          if (path && self.wsRoutes[path]?.drain) {
            self.wsRoutes[path].drain!(ws);
          }
        }
      }
    });

    console.log(`🚀 PrinceJS running on http://localhost:${port}`);
    return server;
  }
}

export const prince = (dev = false, trustProxy = false, maxBodySize?: number) =>
  new Prince(dev, trustProxy, maxBodySize);
