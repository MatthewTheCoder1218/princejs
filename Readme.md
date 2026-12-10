<div align="center">

# 👑 PrinceJS

**Ultra-clean, modern & minimal Bun web framework.**  
Built by a 14-year-old Nigerian developer (started at 13 — every line since). Benchmarks below are reproducible, not a universal ranking.

[![npm version](https://img.shields.io/npm/v/princejs?style=flat-square)](https://www.npmjs.com/package/princejs)
[![GitHub stars](https://img.shields.io/github/stars/MatthewTheCoder1218/princejs?style=flat-square)](https://github.com/MatthewTheCoder1218/princejs)
[![npm downloads](https://img.shields.io/npm/dt/princejs?style=flat-square)](https://www.npmjs.com/package/princejs)
[![license](https://img.shields.io/github/license/MatthewTheCoder1218/princejs?style=flat-square)](https://github.com/MatthewTheCoder1218/princejs/blob/main/LICENSE)

[**Website**](https://princejs.vercel.app) · [**npm**](https://www.npmjs.com/package/princejs) · [**GitHub**](https://github.com/MatthewTheCoder1218/princejs) · [**Twitter**](https://twitter.com/princejs_bun)

</div>

---

## ⚡ Performance

Local `oha -c 100 -z 30s` run: five frameworks, the same JSON route, five 30s reps each on Bun 1.4.2 (Windows 10, Intel i7-6600U). Numbers are hardware-specific and compare only these frameworks.

| Framework | Median Req/s | Peak Req/s |
|-----------|-------------:|-----------:|
| Elysia | 19,227 | 35,269 |
| Hono | 15,135 | 31,204 |
| **PrinceJS** | **11,171** | **29,674** |
| Fastify | 10,151 | 21,005 |
| Express | 8,288 | 16,453 |

> PrinceJS trailed Hono and Elysia and led Fastify and Express in this run. The main entry is 21.5 kB minified / 7.2 kB gzipped, with zero runtime dependencies. See [benchmarks](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/benchmarks.md) for method and reproduction.

---

## 🚀 Quick Start

```bash
bun add princejs
# or
npm install princejs
```

```ts
import { prince } from "princejs";
import { cors, logger } from "princejs/middleware";

const app = prince();

app.use(cors());
app.use(logger());

app.get("/", () => ({ message: "Hello PrinceJS!" }));
app.get("/users/:id", (req) => ({ id: req.params?.id }));

app.listen(3000);
```

**Configuration:** `prince(dev?, trustProxy?, maxBodySize?)`

- `dev` — show error messages and stack traces in 500 responses (default `false`).
- `trustProxy` — trust `X-Forwarded-For` / `X-Real-IP` / `CF-Connecting-IP` (default `false`). Enable only when running behind a proxy you control.
- `maxBodySize` — hard cap for JSON/form bodies in bytes (default `10 * 1024 * 1024`). Applies to chunked bodies too.

**Route patterns:** `:name` captures one segment, `*` matches one segment, and `**` matches the rest:

```ts
app.get("/users/:id", (req) => ({ id: req.params?.id }));
app.get("/files/**", (req) => ({ path: req.params?.["*"] }));
// GET /files/css/main.css → { path: "css/main.css" }
```

- `HEAD` is served automatically by `GET` routes (body stripped) — including `404`/`405` responses.
- JSON/form bodies are parsed for `POST`, `PUT`, `PATCH`, and `DELETE`.
- Encoded slashes (`%2F`) inside a `:param` are rejected as a miss so one segment can't impersonate several.

### Schema-typed routes

Add a `schema` to any route and Zod drives both runtime validation and TypeScript types:

```ts
import { prince } from "princejs";
import { z } from "zod";

const app = prince();

app.post("/users", {
  schema: {
    body: z.object({ name: z.string().min(2) }),
    response: z.object({ id: z.string(), name: z.string() }),
  },
}, (req) => {
  const name = req.parsedBody.name; // string
  return { id: crypto.randomUUID(), name }; // return type is checked
});
```

- `schema.body`, `schema.query`, and `schema.params` are validated before the handler runs.
- Invalid input returns `400 { error: "Validation failed", details }`.
- `req.parsedBody`, `req.query`, and `req.params` are inferred from the schemas.
- Routes without a `schema` keep the classic types: `req.query` is `URLSearchParams`, `req.params` is `Record<string, string> | undefined`.
- Use `app.route("METHOD", path, opts, handler)` for non-standard methods.

---

## Choosing PrinceJS

PrinceJS is a Bun-first framework that keeps routing, middleware, validation, OpenAPI, WebSockets, JSX, SQLite helpers, and deploy adapters in one package. It is a good fit when:

- You are building a Bun app and want batteries included without assembling ten packages.
- You want schema-typed routes and a typed client without code generation.
- You want one API for auth, sessions, rate limits, CORS, CSRF, uploads, SSE, and WebSockets.
- You value a small dependency surface: the core has no runtime dependencies.

Pick a different tool when one of these matters more:

| You need | Better fit |
|---|---|
| A large, mature middleware/plugin ecosystem and first-class multi-runtime edge support | **Hono** |
| Maximum Bun throughput, Eden-style end-to-end types, and a Bun-native plugin ecosystem | **Elysia** |
| A Node-first framework with a mature ecosystem and enterprise tooling | **Express** or **Fastify** |

In our local five-framework benchmark, PrinceJS was behind Hono and Elysia and ahead of Fastify and Express. That makes it a reasonable choice for integrated features and ergonomics, not a claim that it is the fastest framework everywhere. See the [benchmark notes](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/benchmarks.md) and run the benchmark yourself.

Ready to build? Jump to the [recipes](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/recipes.md) for SQLite CRUD, JWT auth, and WebSockets/upload.

---

## 🧰 Features

| Feature | Import |
|---------|--------|
| Routing, Route Grouping, WebSockets (rooms & broadcast), Custom 404, OpenAPI, Plugins, Lifecycle Hooks, Cookies, IP | `princejs` |
| Schema-typed routes (Zod body/query/params validation + response inference) | `princejs` |
| CORS, Logger, JWT, JWKS, Auth, Rate Limit, Validate, Compress, Session, API Key, Secure Headers, CSRF Protection, Timeout, Request ID, IP Restriction, Static Files, Trim Trailing Slash, ETag / 304 Caching, Body Size Limit, Middleware Combinators (`every`, `some`, `except`), `guard()` | `princejs/middleware` |
| File Uploads, SSE, Streaming, In-memory Cache, Input Sanitization, Environment Validation, Response Helpers | `princejs/helpers` |
| Cron Scheduler | `princejs/scheduler` |
| JSX / SSR | `princejs/jsx` |
| SQLite Database | `princejs/db` |
| End-to-End Type Safety | `princejs/client` |
| Vercel Edge adapter | `princejs/vercel` |
| Cloudflare Workers adapter | `princejs/cloudflare` |
| Deno Deploy adapter | `princejs/deno` |
| Node.js / Express adapter | `princejs/node` |

---

## 📚 Documentation

- [Feature guide](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/guide.md) — JSX/SSR, CORS, cookies, sessions, CSRF, rate limits, static files, streaming, SSE, WebSockets, OpenAPI, plugins, hooks, adapters, and a full example.
- [Recipes](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/recipes.md) — SQLite CRUD, JWT auth, and WebSockets/upload.
- [Benchmarks](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/benchmarks.md) — method, raw numbers, and how to reproduce.
- [What's new since 1.x](https://github.com/MatthewTheCoder1218/princejs/blob/main/docs/whats-new-since-1x.md) — the short upgrade summary for anyone who tried PrinceJS around v1.7/v1.8.

---

## 📦 Installation

```bash
bun add princejs
# or
npm install princejs
```

> **Versioning:** PrinceJS follows SemVer. Breaking changes ship only in major releases, features in minor releases, and fixes in patches. See [CHANGELOG.md](CHANGELOG.md).

> **Zero runtime dependencies.** `zod` and `jose` are optional installs that are lazy-loaded only when you use the features that need them:
> - `validate()`, `guard()`, and zod schemas in `openapi()` use whatever `zod` you already import to build your schemas — nothing extra to install.
> - `jwt()`, `signJWT()`, and `jwks()` print a one-line install command (`npm install jose`) the first time you use them if `jose` isn't installed. Nothing else requires it, so a plain `npm install princejs` stays tiny.

**Run it on other runtimes too:**

- Requires **Bun ≥ 1.1.0** for the native server and Bun-only features. `app.listen()` and `princejs/db` (which uses `bun:sqlite`) require Bun.
- Everything else — routing, middleware, helpers, JSX — runs on **Node.js, Deno, and Cloudflare Workers**. Both ESM `import` and CommonJS `require()` work from Node ≥ 20.17 (or 22+).
- Use an adapter for a server entry point on another runtime:
  - Node: `princejs/node` (`toNode`, `toExpress`)
  - Vercel: `princejs/vercel`
  - Cloudflare Workers: `princejs/cloudflare`
  - Deno: `princejs/deno`

Calling `db.sqlite()` outside Bun throws a clear error instead of crashing your app at import time.

---

## 🤝 Contributing

```bash
git clone https://github.com/MatthewTheCoder1218/princejs
cd princejs
bun install
bun test
bun run typecheck
bun run build
```

---

## 🔗 Links

- 🌐 Website: [princejs.vercel.app](https://princejs.vercel.app)
- 📦 npm: [npmjs.com/package/princejs](https://www.npmjs.com/package/princejs)
- 💻 GitHub: [github.com/MatthewTheCoder1218/princejs](https://github.com/MatthewTheCoder1218/princejs)
- 🐦 Twitter: [@princejs_bun](https://twitter.com/princejs_bun)

---

<div align="center">

**PrinceJS: small, fast, and batteries included. 👑**

*Built with ❤️ in Nigeria*

</div>
