import express from "express";

const app = express();
app.get("/", (req, res) => res.json({ message: "Hello PrinceJS!" }));
app.listen(Number(process.env.BENCH_PORT ?? 4005));