import { Elysia } from "elysia";

new Elysia()
  .get("/", () => ({ message: "Hello PrinceJS!" }))
  .listen({ port: Number(process.env.BENCH_PORT ?? 4003) });