# Changelog

All notable changes to PrinceJS are documented here.

## [2.6.2] - 2026-12-10

### Added

- `docs/whats-new-since-1x.md` — an upgrade summary for users coming from 1.x, linked from the README documentation section.

## [2.6.1] - 2026-12-07

### Changed

- README is now a concise overview; the detailed feature guide, recipes, and benchmark methodology moved to `docs/`.

## [2.6.0] - 2026-12-06

### Added

- Schema-typed routes: `app.get/post/put/patch/delete/options`, `app.route`, `group()`, and `openapi().route` accept `{ schema }` and infer `params`, `query`, `body`, and `response` types from Zod.
- Runtime validation for `schema.body`, `schema.query`, and `schema.params`; invalid input returns `400 { error: "Validation failed", details }`.
- Zod-aware client contracts with `defineContract`; `createClient` infers params, query, body, and response from Zod schemas or plain types.
- Compile-time type tests (`test/types.test-d.ts`) and a `bun run typecheck` script.
- Reproducible benchmark runner with interleaved framework order, pinned framework versions, median reporting, and host/runtime output.
- README guide for choosing PrinceJS vs Hono/Elysia/Express/Fastify.
- Copy-paste recipes for SQLite CRUD, JWT auth, and WebSockets/upload.

### Changed

- Client query and path params accept non-string values and serialize them; array query values are appended.
- `GroupRouter` callbacks are typed, and classic variadic routes keep contextual `req` typing alongside the new typed overloads.
- `validate()` is generic over `z.ZodTypeAny`.
- README benchmark wording now presents local five-framework results as reproducible measurements, not a universal ranking.
- `bun run bench` now builds and runs the full benchmark from the repo root.
- Documented supported runtimes: Bun >= 1.1.0 and Node >= 20.17 for Node adapters.

### Fixed

- Typed routes validate query params with `z.coerce` and return the existing validation error shape.
- Schema validation is applied consistently to `openapi().route` handlers.

## [2.5.0] - 2026-12-05

Security, routing, and helper hardening release. See the GitHub release and npm package for details.
