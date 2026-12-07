# Benchmarks

Local benchmark: `oha 1.11 -c 100 -z 30s`, five warmed servers, five sustained reps each, run in the same session with the pinned `bench/` dependencies. All five ran on Bun 1.4.2 on a Windows 10 machine with an Intel Core i7-6600U, answering the same JSON route. These numbers are hardware-specific and compare only these five frameworks. Reproduce with `bun run bench` from the repo root (the script builds first), or run `cd bench && bun install && bun run bench` if you already built. Override `BENCH_DURATION_S`, `BENCH_REPS`, or `BENCH_WARMUP_S` for a quicker local check.

| Framework | Median Req/s | Peak Req/s |
|-----------|-------------:|-----------:|
| Elysia | 19,227 | 35,269 |
| Hono | 15,135 | 31,204 |
| **PrinceJS** | **11,171** | **29,674** |
| Fastify | 10,151 | 21,005 |
| Express | 8,288 | 16,453 |

> In this run, PrinceJS was **1.35× faster than Express**, behind Hono and Elysia, and ships with **zero runtime dependencies**. Latency and throughput vary with hardware; rerun the script before using these numbers in a decision.

**Bundle size** (main entry, minified + gzipped):

| Package | Minified | Minified + Gzipped |
|---------|---------:|-------------------:|
| **PrinceJS** | **21.5 kB** | **7.2 kB** |

> Main entry (`princejs`) only, with `zod` and `jose` external. Middleware, JSX, helpers, and adapters are separate entry points, so you only pay for what you import.
