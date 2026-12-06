import type { z } from "zod";

/**
 * princejs/client - End-to-end type-safe API client
 *
 * Define an API contract shared between server and client. The client infers
 * request/response types from the contract—no code generation required.
 *
 * @example
 * // shared/api.ts - Define contract (shared or imported by both server & client)
 * export type ApiContract = {
 *   "GET /health": { response: { ok: boolean } };
 *   "GET /users/:id": { params: { id: string }; response: { id: string; name: string } };
 *   "POST /users": { body: { name: string }; response: { id: string; name: string } };
 * };
 *
 * @example
 * // client.ts
 * import { createClient } from "princejs/client";
 * import type { ApiContract } from "./shared/api";
 *
 * const client = createClient<ApiContract>("http://localhost:3000");
 *
 * const health = await client.get("/health");        // { ok: boolean }
 * const user = await client.get("/users/:id", { params: { id: "1" } });
 * const created = await client.post("/users", { body: { name: "Alice" } });
 */

// --- Contract types ---

/** A single route in the API contract. Key format: "METHOD /path/:param" */
export interface RouteDef {
  /** Path params object or Zod schema (e.g. z.object({ id: z.string() })) */
  params?: Record<string, string> | z.ZodTypeAny;
  /** Query params object or Zod schema */
  query?: Record<string, string> | z.ZodTypeAny;
  /** Request body for POST/PUT/PATCH (type or Zod schema) */
  body?: unknown;
  /** Response type or Zod schema (default: unknown) */
  response?: unknown;
}

/** API contract: maps "METHOD /path" to route definition */
export type PrinceApiContract = Record<string, RouteDef>;

/** Infer a field from a contract entry, unwrapping Zod schemas. */
export type ClientField<T> = T extends z.ZodTypeAny ? z.infer<T> : T;

/** Define a contract while preserving Zod schema output types. */
export const defineContract = <const C extends PrinceApiContract>(contract: C): C => contract;

// --- Type helpers ---

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Extract route keys for a method */
type KeysForMethod<C extends PrinceApiContract, M extends Method> = Extract<
  keyof C,
  `${M} ${string}`
>;

/** Path part from key "GET /users/:id" -> "/users/:id" */
type PathFromKey<K extends string> = K extends `${Method} ${infer P}` ? P : never;

/** Route def for a key */
type DefFor<C extends PrinceApiContract, K extends keyof C> = C[K] extends RouteDef
  ? C[K]
  : never;

/** Field type from route def, unwrapping Zod schemas. */
type FieldType<D, K extends PropertyKey, Fallback> = K extends keyof D
  ? ClientField<D[K]>
  : Fallback;

/** Response type from route def */
type ResponseType<D> = FieldType<D, "response", unknown>;

/** Params type from route def */
type ParamsType<D> = FieldType<D, "params", never>;

/** Body type from route def */
type BodyType<D> = FieldType<D, "body", undefined>;

/** Query type from route def */
type QueryType<D> = FieldType<D, "query", Record<string, string>>;

/** Params required only when the contract declares them. */
type ParamsOpts<D> = "params" extends keyof D
  ? { params: ParamsType<D> }
  : { params?: never };

/** Options for GET/DELETE (params, query) */
type GetOpts<D> = ParamsOpts<D> & { query?: QueryType<D> };

/** Options for POST/PUT/PATCH */
type MutateOpts<D> = ParamsOpts<D> &
  ("body" extends keyof D ? { body: BodyType<D> } : { body?: BodyType<D> }) & {
    query?: QueryType<D>;
  };

// --- Runtime helpers ---

function buildPath(pattern: string, params?: Record<string, unknown>): string {
  if (!params) return pattern;
  const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = pattern;
  for (const [k, v] of Object.entries(params)) {
    // Only replace `:param` when it's a full path segment placeholder (followed
    // by "/", "?", "#", or end) — so `:id` never corrupts a literal `:id2`.
    out = out.replace(
      new RegExp(`:${escapeRegExp(k)}(?=[/?#]|$)`, "g"),
      encodeURIComponent(String(v))
    );
  }
  return out;
}

function buildUrl(base: string, path: string, query?: Record<string, unknown>): string {
  // Join manually so a base path prefix (e.g. https://x/api + /users) is kept;
  // `new URL(path, base)` would drop "/api".
  const root = base.replace(/\/$/, "");
  const url = new URL(root + (path.startsWith("/") ? path : `/${path}`));
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers as Record<string, string>),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API error ${res.status}: ${text}`);
  }
  // 204/205 and empty bodies have nothing to parse.
  if (res.status === 204 || res.status === 205) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

// --- Client implementation ---

export interface ClientOptions {
  /** Base fetch init (headers, credentials, etc.) */
  init?: RequestInit;
}

/**
 * Create an end-to-end type-safe API client from a contract.
 * Share the contract type between server and client for full type safety.
 */
export function createClient<C extends PrinceApiContract>(
  baseUrl: string,
  options?: ClientOptions
): PrinceClient<C> {
  const base = baseUrl.replace(/\/$/, "");
  const init = options?.init ?? {};

  const get = async <K extends KeysForMethod<C, "GET">>(
    path: PathFromKey<K>,
    opts?: GetOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>> => {
    const def = {} as RouteDef;
    const params = opts && "params" in opts
      ? (opts.params as Record<string, unknown> | undefined)
      : undefined;
    const query = opts?.query as Record<string, unknown> | undefined;
    const builtPath = buildPath(path, params);
    const url = buildUrl(base, builtPath, query);
    return fetchJson(url, init);
  };

  const post = async <K extends KeysForMethod<C, "POST">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>> => {
    const params = opts && "params" in opts
      ? (opts.params as Record<string, unknown> | undefined)
      : undefined;
    const body = opts && "body" in opts ? opts.body : undefined;
    const query = opts?.query as Record<string, unknown> | undefined;
    const builtPath = buildPath(path, params);
    const url = buildUrl(base, builtPath, query);
    return fetchJson(url, {
      ...init,
      method: "POST",
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  const put = async <K extends KeysForMethod<C, "PUT">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>> => {
    const params = opts && "params" in opts
      ? (opts.params as Record<string, unknown> | undefined)
      : undefined;
    const body = opts && "body" in opts ? opts.body : undefined;
    const query = opts?.query as Record<string, unknown> | undefined;
    const builtPath = buildPath(path, params);
    const url = buildUrl(base, builtPath, query);
    return fetchJson(url, {
      ...init,
      method: "PUT",
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  const patch = async <K extends KeysForMethod<C, "PATCH">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>> => {
    const params = opts && "params" in opts
      ? (opts.params as Record<string, unknown> | undefined)
      : undefined;
    const body = opts && "body" in opts ? opts.body : undefined;
    const query = opts?.query as Record<string, unknown> | undefined;
    const builtPath = buildPath(path, params);
    const url = buildUrl(base, builtPath, query);
    return fetchJson(url, {
      ...init,
      method: "PATCH",
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  const del = async <K extends KeysForMethod<C, "DELETE">>(
    path: PathFromKey<K>,
    opts?: GetOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>> => {
    const params = opts && opts.params
      ? (opts.params as Record<string, unknown>)
      : undefined;
    const query = opts?.query as Record<string, unknown> | undefined;
    const builtPath = buildPath(path, params);
    const url = buildUrl(base, builtPath, query);
    return fetchJson(url, { ...init, method: "DELETE" });
  };

  return {
    get,
    post,
    put,
    patch,
    delete: del,
    /** Raw fetch for custom requests */
    fetch: (path: string, reqInit?: RequestInit) =>
      globalThis.fetch(`${base}${path}`, { ...init, ...reqInit }),
  } as PrinceClient<C>;
}

/** Typed client interface */
export interface PrinceClient<C extends PrinceApiContract> {
  get<K extends KeysForMethod<C, "GET">>(
    path: PathFromKey<K>,
    opts?: GetOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>>;
  post<K extends KeysForMethod<C, "POST">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>>;
  put<K extends KeysForMethod<C, "PUT">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>>;
  patch<K extends KeysForMethod<C, "PATCH">>(
    path: PathFromKey<K>,
    opts: MutateOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>>;
  delete<K extends KeysForMethod<C, "DELETE">>(
    path: PathFromKey<K>,
    opts?: GetOpts<DefFor<C, K>>
  ): Promise<ResponseType<DefFor<C, K>>>;
  /** Raw fetch (untyped) for custom requests */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}
