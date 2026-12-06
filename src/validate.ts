// Body validation middleware. Kept free of Node built-in imports so the core
// framework (prince.ts) can be bundled for edge runtimes (Cloudflare/Vercel).
import type { z } from "zod";

export const validate = <S extends z.ZodTypeAny>(schema: S) => {
  return async (req: any, next: Function) => {
    let bodyData = req.parsedBody;

    // The core parses JSON/form bodies before middleware runs, so this fallback
    // only matters when validate() is used standalone. Use `=== undefined`
    // so falsy valid bodies (false, 0, "", null) are still validated.
    if (bodyData === undefined && ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      const ct = req.headers.get("content-type") || "";

      if (ct.includes("application/json")) {
        try {
          const text = await req.clone().text();
          if (text) bodyData = JSON.parse(text);
        } catch {
          return new Response(
            JSON.stringify({ error: "Invalid JSON" }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
      } else if (ct.includes("application/x-www-form-urlencoded")) {
        try {
          const text = await req.clone().text();
          if (text) bodyData = Object.fromEntries(new URLSearchParams(text));
        } catch {
          return new Response(
            JSON.stringify({ error: "Invalid form data" }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
      }
    }

    if (bodyData !== undefined) {
      const result = schema.safeParse(bodyData);

      if (!result.success) {
        return new Response(
          JSON.stringify({
            error: "Validation failed",
            details: result.error.issues.map((e) => ({
              path: e.path.join("."),
              message: e.message,
            })),
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      req.parsedBody = result.data;
      Object.defineProperty(req, "body", {
        value: result.data,
        writable: true,
        configurable: true,
      });
    }

    return next();
  };
};
