// Benchmark server — measures the published dist build of PrinceJS.
import { prince } from "../../dist/prince.js";

const app = prince();
app.get("/", () => ({ message: "Hello PrinceJS!" }));
app.listen(Number(process.env.BENCH_PORT ?? 4001));