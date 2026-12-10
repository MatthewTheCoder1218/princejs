# What's new since 1.x

If you tried PrinceJS around the v1.7 / v1.8 era (late 2025 / early 2026), here is the short version of what changed by **v2.6.1**.

## Highlights

- **Schema-typed routes.** `body`, `query`, and `params` can be declared with Zod. PrinceJS validates them before the handler runs and infers `req.parsedBody` / `req.query` / `req.params` types. Invalid input returns `400 { error: "Validation failed", details }`.
- **Typed client.** `defineContract` + `createClient<typeof contract>()` infer request and response types from the same Zod schemas (or plain TS types), without code generation.
- **Security & correctness hardening.** Signed sessions, CSRF double-submit protection, routing/validation fixes, body-size limits, and safer defaults across middleware (2.3.0–2.5.0).
- **More built-ins.** OpenAPI + Scalar docs, lifecycle hooks, plugins, WebSocket rooms/broadcast, SSE helpers, ETag/304, static files, upload/stream helpers, cron, JSX/SSR, SQLite helpers, and deploy adapters (Node/Express, Vercel, Cloudflare Workers, Deno).
- **Reproducible benchmarks.** The benchmark runner pins framework versions, rotates order, warms up, reports medians, and prints the machine/runtime. Results are documented as local measurements, not a universal ranking.
- **Release discipline.** SemVer releases, a changelog, CI typecheck + tests on every push, and a tag-driven publish workflow.

## Details

- Full release notes: [CHANGELOG.md](../CHANGELOG.md) and [GitHub Releases](https://github.com/MatthewTheCoder1218/princejs/releases)
- Feature guide: [guide.md](./guide.md)
- Copy-paste recipes: [recipes.md](./recipes.md)
- Benchmarks: [benchmarks.md](./benchmarks.md)

## Upgrade note

PrinceJS 2.x is the current line. If you are coming from 1.x, start from the [Quick Start](../Readme.md#-quick-start) and the [typed-routes example](../Readme.md#schema-typed-routes) — the route API is familiar, but schema-typed handlers and the typed client are the big DX upgrades.
