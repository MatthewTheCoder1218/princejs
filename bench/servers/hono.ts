import { Hono } from "hono";

const app = new Hono().get("/", (c) => c.json({ message: "Hello PrinceJS!" }));
export default {
  port: Number(process.env.BENCH_PORT ?? 4002),
  fetch: app.fetch,
};