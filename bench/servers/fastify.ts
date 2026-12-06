import Fastify from "fastify";

const app = Fastify();
app.get("/", async () => ({ message: "Hello PrinceJS!" }));
app.listen({ port: Number(process.env.BENCH_PORT ?? 4004) });