import { z } from "zod";
import { prince } from "../src/prince";
import { createClient, defineContract } from "../src/client";

const app = prince();

app.get("/users/:id", {
  schema: {
    params: z.object({ id: z.string() }),
    query: z.object({ page: z.coerce.number() }),
    response: z.object({ id: z.string(), page: z.number() }),
  },
}, (req) => {
  const id: string = req.params.id;
  const page: number = req.query.page;

  // @ts-expect-error unknown path param
  req.params.nope;

  // @ts-expect-error typed query is not URLSearchParams
  req.query.get("page");

  return { id, page };
});

app.post("/items", {
  schema: { body: z.object({ name: z.string() }) },
}, (req) => {
  const name: string = req.parsedBody.name;

  // @ts-expect-error unknown body field
  req.parsedBody.nope;

  return { name };
});

const middleware = async (_req: any, next: any) => next();

app.get("/mid", {
  schema: { query: z.object({ q: z.string() }) },
}, middleware, (req) => ({ q: req.query.q }));

app.group("/api", (r) => {
  r.get("/things/:id", {
    schema: { params: z.object({ id: z.string() }) },
  }, (req) => ({ id: req.params.id }));
});

app.get("/classic", (req) => ({ q: req.query?.get("q") }));
app.get("/classic-mw", middleware, middleware, (req) => ({ q: req.query?.get("q") }));

app.group("/classic-group", (r) => {
  r.get("/x", (req) => ({ q: req.query?.get("q") }));
});

// @ts-expect-error wrong response type
app.get("/bad-response", { schema: { response: z.object({ ok: z.boolean() }) } }, () => ({ ok: "yes" }));

const api = app.openapi({ title: "Typed", version: "1.0.0" });

api.route("POST", "/items", {
  schema: {
    body: z.object({ name: z.string() }),
    response: z.object({ id: z.string() }),
  },
}, (req) => {
  const name: string = req.parsedBody.name;
  return { id: name };
});

// @ts-expect-error wrong response type
api.route("GET", "/bad-response", { schema: { response: z.object({ n: z.number() }) } }, () => ({ n: "x" }));

const contract = defineContract({
  "GET /users/:id": {
    params: z.object({ id: z.string() }),
    query: z.object({ page: z.coerce.number() }),
    response: z.object({ id: z.string(), page: z.number() }),
  },
  "POST /users": {
    body: z.object({ name: z.string() }),
    response: z.object({ id: z.string() }),
  },
  "DELETE /users/:id": {
    params: z.object({ id: z.string() }),
    response: z.object({ ok: z.boolean() }),
  },
});

const client = createClient<typeof contract>("http://localhost:3000");

async function checkClient() {
  const user = await client.get("/users/:id", {
    params: { id: "1" },
    query: { page: 2 },
  });
  const id: string = user.id;
  const page: number = user.page;

  const created = await client.post("/users", { body: { name: "Alice" } });
  const createdId: string = created.id;

  const deleted = await client.delete("/users/:id", { params: { id: "1" } });
  const ok: boolean = deleted.ok;

  // @ts-expect-error wrong query field type
  await client.get("/users/:id", { params: { id: "1" }, query: { page: "two" } });

  // @ts-expect-error missing required params
  await client.get("/users/:id", {});

  // @ts-expect-error wrong body type
  await client.post("/users", { body: { name: 1 } });

  void id;
  void page;
  void createdId;
  void ok;
}

void checkClient;
