// princejs/scheduler.ts

// Expand one cron field ("*", "5", "1,3", "1-5", "*/15", "1-30/2") to a set.
// Returns null for "*" (means "any value").
const expandCronField = (field: string, min: number, max: number): Set<number> | null => {
  if (field === "*") return null;
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Math.max(1, parseInt(stepPart, 10)) : 1;
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      lo = a;
      hi = b;
    } else {
      lo = hi = Number(rangePart);
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    for (let v = lo; v <= hi; v += step) {
      // Day-of-week accepts 7 as an alias for Sunday (0).
      values.add(max === 6 ? v % 7 : v);
    }
  }
  return values;
};

const matchCronField = (field: string, value: number, min: number, max: number): boolean => {
  const set = expandCronField(field, min, max);
  if (set === null) return true;
  return set.has(max === 6 ? value % 7 : value);
};

export const cron = (pattern: string, task: () => void | Promise<void>) => {
  const parts = pattern.trim().split(/\s+/);
  const [minute = "*", hour = "*", day = "*", month = "*", dow = "*"] = parts;

  console.log(`CRON REGISTERED: ${pattern} → ${task.toString().slice(0, 50)}...`);

  let lastMinuteKey = "";

  const check = () => {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (key === lastMinuteKey) return;
    lastMinuteKey = key;

    const matchMinute = matchCronField(minute, now.getMinutes(), 0, 59);
    const matchHour   = matchCronField(hour,   now.getHours(),   0, 23);
    const matchMonth  = matchCronField(month,  now.getMonth() + 1, 1, 12);
    const matchDay    = matchCronField(day,    now.getDate(),    1, 31);
    const matchDow    = matchCronField(dow,    now.getDay(),     0, 6);

    // Standard cron: when both day-of-month and day-of-week are restricted,
    // either may match. Otherwise both must match.
    const domAny = day === "*";
    const dowAny = dow === "*";
    const dayMatches =
      !domAny && !dowAny ? (matchDay || matchDow) : (matchDay && matchDow);

    if (matchMinute && matchHour && matchMonth && dayMatches) {
      console.log(`CRON TRIGGERED: ${pattern} @ ${now.toLocaleTimeString()}`);
      try {
        Promise.resolve(task()).catch((e) => console.error("CRON ERROR:", e));
      } catch (e) {
        console.error("CRON ERROR:", e);
      }
    }
  };

  // Align ticks to the next minute boundary instead of drifting by 60s.
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    const delay = 60_000 - (Date.now() % 60_000) + 50;
    timer = setTimeout(() => { check(); schedule(); }, delay);
    (timer as any).unref?.();
  };

  check();
  schedule();

  return { stop: () => clearTimeout(timer) };
};

// === OPENAPI ===

export interface OpenAPISpec {
  openapi: string;
  info: { title: string; version: string; [key: string]: unknown };
  paths: Record<string, unknown>;
  components?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ScalarOptions {
  /** Scalar theme. Options: "default" | "alternate" | "moon" | "purple" | "solarized" | "bluePlanet" | "deepSpace" | "saturn" | "kepler" | "mars" | "none" */
  theme?: string;
  /** Page title shown in the browser tab. Defaults to the spec's info.title. */
  pageTitle?: string;
  /** Layout mode. "modern" (default) or "classic" */
  layout?: "modern" | "classic";
  /** Hide the spec download button. */
  hideDownloadButton?: boolean;
  /** Custom CSS injected into the page. */
  customCss?: string;
}

export interface OpenAPIBuilder {
  /** The raw spec object — mutate this to add paths, components, etc. */
  spec: OpenAPISpec;

  /** Backward-compatible direct accessors — mirrors spec.openapi / .info / .paths */
  readonly openapi: string;
  readonly info: OpenAPISpec["info"];
  readonly paths: OpenAPISpec["paths"];

  /**
   * Returns a plain-function route handler that serves the Scalar UI.
   * Mount it on any path in your router.
   *
   * Works with any framework that uses `(req, res) => void` handlers
   * (Node http, Express, Fastify inject, etc.).
   *
   * @example
   * // Plain Node http
   * server.on("request", (req, res) => {
   *   if (req.url === "/docs")  return api.scalar()(req, res);
   *   if (req.url === "/openapi.json") return api.json()(req, res);
   * });
   *
   * @example
   * // Express / Hono-style
   * app.get("/docs", api.scalar({ theme: "moon" }));
   * app.get("/openapi.json", api.json());
   */
  scalar(options?: ScalarOptions): (req: unknown, res: {
    writeHead(status: number, headers: Record<string, string>): void;
    end(body: string): void;
  }) => void;

  /**
   * Returns a route handler that serves the raw OpenAPI spec as JSON.
   *
   * @example
   * app.get("/openapi.json", api.json());
   */
  json(): (req: unknown, res: {
    writeHead(status: number, headers: Record<string, string>): void;
    end(body: string): void;
  }) => void;
}

const escapeHtml = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#x27;",
  }[char] ?? char));

export const renderScalarHtml = (spec: OpenAPISpec, options: ScalarOptions = {}): string => {
  const {
    pageTitle = (spec.info.title as string) ?? "API Reference",
    theme = "default",
    layout = "modern",
    hideDownloadButton = false,
    customCss = "",
  } = options;
  // Prevent </script> / </style> / </title> from breaking out of their tags.
  const specJson = JSON.stringify(spec)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const safeCss = customCss.replace(/<\//g, "<\\/");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(pageTitle)}</title>
    ${safeCss ? `<style>${safeCss}</style>` : ""}
  </head>
  <body>
    <script
      id="api-reference"
      type="application/json"
      data-theme="${escapeHtml(theme)}"
      data-layout="${escapeHtml(layout)}"
      ${hideDownloadButton ? 'data-hide-download-button="true"' : ""}
    >${specJson}</script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;
};

/**
 * Creates an OpenAPI builder with a `.scalar()` and `.json()` route handler,
 * mirroring the Hono / @scalar/hono-api-reference middleware pattern —
 * but framework-agnostic.
 *
 * @example
 * import http from "http";
 * import { openapi } from "./scheduler";
 *
 * const api = openapi({ title: "My API", version: "1.0.0" });
 *
 * api.spec.paths["/hello"] = {
 *   get: { summary: "Say hello", responses: { 200: { description: "OK" } } },
 * };
 *
 * http.createServer((req, res) => {
 *   if (req.url === "/docs")         return api.scalar({ theme: "moon" })(req, res);
 *   if (req.url === "/openapi.json") return api.json()(req, res);
 * }).listen(3000);
 */
export const openapi = (info: { title: string; version: string }): OpenAPIBuilder => {
  const spec: OpenAPISpec = { openapi: "3.0.0", info, paths: {} };

  return {
    spec,

    // Expose spec fields at top level for backward compatibility —
    // so openapi(info).openapi / .info / .paths all work directly.
    get openapi() { return spec.openapi; },
    get info()    { return spec.info; },
    get paths()   { return spec.paths; },

    scalar(options: ScalarOptions = {}) {
      return (_req: unknown, res: { writeHead: Function; end: Function }) => {
        const html = renderScalarHtml(spec, options);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      };
    },

    json() {
      return (_req: unknown, res: { writeHead: Function; end: Function }) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(spec, null, 2));
      };
    },
  };
};