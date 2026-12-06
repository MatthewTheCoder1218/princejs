# PrinceJS benchmarks

This folder contains the benchmark runner and the five identical JSON servers used in the README table.

## Reproduce

Prerequisites:

- Bun `1.4.2` (the version used for the README numbers; the runner warns on other versions)
- `oha` `1.11+` on `PATH`
- A machine that is otherwise idle

From the repository root:

```bash
bun run bench
```

That builds `dist/` first, then runs the benchmark. If you already built, you can run:

```bash
cd bench
bun install
bun run bench
```

## Method

- Framework versions are pinned in `package.json` and `bun.lock`.
- One warmed server per framework, all started before measurement.
- Five measured reps per framework by default.
- Each rep runs every framework once; the starting framework rotates per rep.
- Reported median is the median of the rep averages; peak is the highest rep peak.
- Results are hardware-specific. Do not compare them with runs from another machine.

Quick smoke test without changing the defaults:

```bash
BENCH_WARMUP_S=1 BENCH_DURATION_S=2 BENCH_REPS=2 bun run bench
```

The exact JSON route is `GET /` returning `{ "message": "Hello PrinceJS!" }` in every server.
