# Recipes

Three small, copy-paste starting points. Each one is a complete server file.

### 1. SQLite CRUD

```bash
bun add princejs zod
```

```ts
// todos.ts
import { prince } from "princejs";
import { db } from "princejs/db";
import { z } from "zod";

const app = prince();
const todos = db.sqlite("app.sqlite", `
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0
  )
`);

const Todo = z.object({
  id: z.number(),
  title: z.string(),
  done: z.boolean(),
});
const Params = z.object({ id: z.coerce.number().int().positive() });

const toTodo = (row: any) => ({
  id: Number(row.id),
  title: String(row.title),
  done: row.done === 1,
});

app.get("/todos", {
  schema: { response: z.array(Todo) },
}, () => todos.query("SELECT * FROM todos ORDER BY id").map(toTodo));

app.post("/todos", {
  schema: {
    body: z.object({ title: z.string().min(1) }),
    response: Todo,
  },
}, (req) => {
  const result = todos.run("INSERT INTO todos (title) VALUES (?)", [
    req.parsedBody.title,
  ]);
  const row = todos.get("SELECT * FROM todos WHERE id = ?", [result.lastInsertRowid]);
  return toTodo(row);
});

app.get("/todos/:id", {
  schema: { params: Params, response: Todo },
}, (req) => {
  const row = todos.get("SELECT * FROM todos WHERE id = ?", [req.params.id]);
  if (!row) return new Response("Not found", { status: 404 });
  return toTodo(row);
});

app.put("/todos/:id", {
  schema: {
    params: Params,
    body: z.object({ title: z.string().min(1), done: z.boolean() }),
    response: Todo,
  },
}, (req) => {
  todos.run("UPDATE todos SET title = ?, done = ? WHERE id = ?", [
    req.parsedBody.title,
    req.parsedBody.done ? 1 : 0,
    req.params.id,
  ]);
  const row = todos.get("SELECT * FROM todos WHERE id = ?", [req.params.id]);
  if (!row) return new Response("Not found", { status: 404 });
  return toTodo(row);
});

app.delete("/todos/:id", {
  schema: { params: Params, response: z.object({ deleted: z.boolean() }) },
}, (req) => {
  const result = todos.run("DELETE FROM todos WHERE id = ?", [req.params.id]);
  return { deleted: result.changes > 0 };
});

app.listen(3000);
```

```bash
bun run todos.ts
curl -X POST localhost:3000/todos \
  -H 'content-type: application/json' \
  -d '{"title":"Ship the docs"}'
```

`/todos/:id` uses `z.coerce.number()`, so the path string becomes a `number` before the handler runs.

### 2. JWT auth

```bash
bun add princejs zod jose
```

```ts
// auth.ts
import { prince } from "princejs";
import { auth, jwt, signJWT } from "princejs/middleware";
import { z } from "zod";

const secret = new TextEncoder().encode(
  process.env.JWT_SECRET ?? "dev-only-secret-change-me"
);
const app = prince();

// Verifies any supplied Bearer token and sets req.user.
app.use(jwt(secret));

app.post("/login", {
  schema: {
    body: z.object({
      email: z.string().email(),
      password: z.string().min(1),
    }),
    response: z.object({ token: z.string() }),
  },
}, async (req) => {
  // Demo only: replace with a database lookup and a real password hash check.
  if (req.parsedBody.password !== "correct-horse") {
    return new Response(JSON.stringify({ error: "Invalid credentials" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const token = await signJWT(
    { sub: req.parsedBody.email, role: "user" },
    secret,
    "1h"
  );
  return { token };
});

app.get("/me", auth(), (req) => ({ user: req.user }));

app.listen(3000);
```

```bash
bun run auth.ts
TOKEN=$(curl -s localhost:3000/login \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"correct-horse"}' | jq -r .token)
curl localhost:3000/me -H "authorization: Bearer $TOKEN"
```

Use a real secret from the environment in production, and verify passwords with `Bun.password.verify()` instead of the demo check.

### 3. WebSockets + upload

```ts
// chat-upload.ts
import { prince } from "princejs";
import { upload } from "princejs/helpers";

const app = prince();

app.ws("/chat", {
  open(ws) {
    ws.join("lobby");
    ws.send("joined lobby");
  },
  message(ws, msg) {
    ws.broadcast("lobby", msg);
  },
  close(ws) {
    // Rooms are cleaned up automatically.
  },
});

app.post("/upload", upload({
  field: "file",
  maxSize: 2 * 1024 * 1024,
  allowedTypes: ["image/png", "image/jpeg"],
}));

app.listen(3000);
```

```js
// Browser
const ws = new WebSocket("ws://localhost:3000/chat");
ws.onmessage = (event) => console.log(event.data);
ws.onopen = () => ws.send("hello everyone");
```

```bash
curl -F 'file=@photo.png' localhost:3000/upload
```

`upload()` validates type/size and returns file metadata. If you need to persist the file, use `req.formData()` in your own handler and write it with `Bun.write()`.
