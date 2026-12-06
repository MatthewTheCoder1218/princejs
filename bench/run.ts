// princejs bench runner
//
// Usage:  bun run bench            (from the repo root; builds dist first)
//         cd bench && bun run bench (if you already built)
// Prereq: oha 1.11+ on PATH (https://github.com/hatoo/oha). README numbers
// were measured on Bun 1.4.2; the runner warns when you use another version.
//
// Methodology: start all five servers, warm each once, then run measured reps.
// Each rep runs every framework exactly once, with the starting framework
// rotated so no framework always runs first/last. Reported Median = median of
// rep averages; Peak = max of rep peaks. Keep the machine otherwise idle.

import { spawn } from "bun";
import { cpus, platform, release } from "node:os";

const BENCH_DIR = import.meta.dir;
const SERVERS_DIR = `${BENCH_DIR}/servers`;
const CONCURRENCY = 100;
const DURATION_S = Number(process.env.BENCH_DURATION_S ?? 30);
const REPS = Number(process.env.BENCH_REPS ?? 5);
const WARMUP_S = Number(process.env.BENCH_WARMUP_S ?? 10);
const BENCHMARK_BUN = "1.4.2";

interface Framework {
  name: string;
  file: string;
}

const FRAMEWORKS: Framework[] = [
  { name: "Elysia", file: "elysia.ts" },
  { name: "Hono", file: "hono.ts" },
  { name: "PrinceJS", file: "prince.ts" },
  { name: "Fastify", file: "fastify.ts" },
  { name: "Express", file: "express.ts" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function portReady(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${port}/`);
      if (res.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

async function runOha(port: number, seconds: number): Promise<{ avg: number; peak: number; total: number }> {
  const proc = spawn([
    "oha",
    "-c", String(CONCURRENCY),
    "-z", `${seconds}s`,
    "--no-tui",
    "--output-format", "json",
    `http://localhost:${port}/`,
  ], { stdout: "pipe", stderr: "pipe" });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  if (exit !== 0) throw new Error(`oha failed (exit ${exit}): ${stderr || stdout}`);

  const json = JSON.parse(stdout);
  return { avg: json.rps.mean, peak: json.rps.max, total: json.summary?.total ?? 0 };
}

async function startServer(fw: Framework, port: number) {
  const proc = spawn(["bun", "run", `${SERVERS_DIR}/${fw.file}`], {
    env: { ...process.env, BENCH_PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const ready = await portReady(port, 15_000);
  if (!ready) {
    proc.kill();
    await proc.exited;
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    throw new Error(
      `server ${fw.name} did not start on port ${port}\n${stderr || stdout}`
    );
  }
  return proc;
}

const results = new Map<string, { name: string; runs: { avg: number; peak: number }[] }>();
for (const fw of FRAMEWORKS) results.set(fw.name, { name: fw.name, runs: [] });

console.log(`PrinceJS bench - ${CONCURRENCY} connections x ${DURATION_S}s, ${REPS} measured reps per framework (+${WARMUP_S}s warm-up each)`);
console.log(`Runtime: Bun ${Bun.version}; Host: ${platform()} ${release()}; CPU: ${cpus()[0]?.model ?? "unknown"}`);
if (Bun.version !== BENCHMARK_BUN) {
  console.log(`Warning: README numbers were measured on Bun ${BENCHMARK_BUN}; this run is Bun ${Bun.version}.`);
}
console.log(`Frameworks: ${FRAMEWORKS.map((f) => f.name).join(", ")}\n`);

const basePort = 18_000 + Math.floor(Math.random() * 2_000);
const servers = new Map<string, { proc: ReturnType<typeof spawn>; port: number }>();

try {
  // Start every server once, then keep the same instances for all reps.
  for (const [i, fw] of FRAMEWORKS.entries()) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !servers.has(fw.name); attempt++) {
      const port = basePort + i + attempt * FRAMEWORKS.length;
      try {
        const proc = await startServer(fw, port);
        servers.set(fw.name, { proc, port });
      } catch (error) {
        lastError = error;
        if (attempt === 0) console.log(`  retrying ${fw.name} on another port...`);
      }
    }
    if (!servers.has(fw.name)) throw lastError;
  }

  for (const fw of FRAMEWORKS) {
    const { port } = servers.get(fw.name)!;
    const warm = await runOha(port, WARMUP_S);
    console.log(`  [warm] ${fw.name.padEnd(9)} avg ${eRuns(warm.avg)}  peak ${eRuns(warm.peak)}`);
  }

  for (let rep = 0; rep < REPS; rep++) {
    const order = FRAMEWORKS.map(
      (_, i) => FRAMEWORKS[(i + rep) % FRAMEWORKS.length]
    );
    for (const fw of order) {
      const { port } = servers.get(fw.name)!;
      const r = await runOha(port, DURATION_S);
      results.get(fw.name)!.runs.push(r);
      console.log(
        `  rep ${rep + 1}/${REPS}  ${fw.name.padEnd(9)} avg ${eRuns(r.avg)}  peak ${eRuns(r.peak)}`
      );
    }
  }
} finally {
  for (const { proc } of servers.values()) proc.kill();
  await sleep(300);
}

// Aggregate
console.log("\n==== RESULTS ====");
console.log("| Framework | Median Req/s | Peak Req/s |");
console.log("|-----------|-------------:|-----------:|");
const table = [...results.entries()]
  .map(([name, { runs }]) => {
    const median = Math.round(medianOf(runs.map((r) => r.avg)));
    const peak = Math.round(Math.max(...runs.map((r) => r.peak)));
    return { name, median, peak };
  })
  .sort((a, b) => b.median - a.median);

for (const { name, median, peak } of table) {
  console.log(`| ${name.padEnd(9)} | ${String(median).padStart(12)} | ${String(peak).padStart(10)} |`);
}
const prince = table.find((t) => t.name === "PrinceJS")!;
const fastest = table[0];
console.log(`\nPrinceJS is ${(prince.median / fastest.median).toFixed(3)} of fastest (${fastest.name}); raw ${prince.median.toLocaleString()} req/s median.`);

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function eRuns(n: number) {
  return String(Math.round(n)).padStart(7);
}
