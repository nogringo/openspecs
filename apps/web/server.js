import { createServer } from "node:http";
import path from "node:path";
import compression from "compression";
import express from "express";
import morgan from "morgan";

const DEVELOPMENT = process.env.NODE_ENV === "development";
const PORT = Number.parseInt(process.env.PORT ?? (DEVELOPMENT ? "5173" : "3000"), 10);
// Vite's own default in development, which keeps the dev server off the network.
const HOST = process.env.HOST ?? (DEVELOPMENT ? "localhost" : undefined);

const app = express();
app.disable("x-powered-by");
app.use(compression());

/** The module `server/app.ts` compiles to: the pages, and the relay's websocket. */
let load;

if (DEVELOPMENT) {
  const vite = await import("vite").then(({ createServer }) =>
    createServer({ server: { middlewareMode: true } }),
  );
  load = async () => {
    try {
      return await vite.ssrLoadModule("./server/app.ts");
    } catch (error) {
      if (error instanceof Error) vite.ssrFixStacktrace(error);
      throw error;
    }
  };
  app.use(vite.middlewares);
  app.use(async (req, res, next) => {
    try {
      const { handler } = await load();
      await handler(req, res, next);
    } catch (error) {
      next(error);
    }
  });
} else {
  const client = path.join(import.meta.dirname, "build/client");
  app.use(
    "/assets",
    express.static(path.join(client, "assets"), { immutable: true, maxAge: "1y" }),
  );
  app.use(express.static(client));
  app.use(express.static(path.join(import.meta.dirname, "public"), { maxAge: "1h" }));
  app.use(morgan("tiny"));
  const built = await import("./build/server/index.js");
  load = async () => built;
  app.use(built.handler);
}

const server = createServer(app);
server.on("upgrade", (request, socket, head) => {
  load().then(
    ({ upgrade }) => upgrade(request, socket, head),
    () => socket.destroy(),
  );
});
server.listen({ port: PORT, host: HOST }, () => {
  console.log(`http://${HOST ?? "localhost"}:${PORT}`);
});

/** Long enough for clients to answer a close, short of Docker's ten seconds before it kills. */
const SHUTDOWN_MS = 5000;

// The background jobs and, in development, Vite's watchers would keep the process alive.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    setTimeout(() => process.exit(0), SHUTDOWN_MS).unref();
    server.close(() => process.exit(0));
    load().then(
      ({ closeSockets }) => closeSockets(),
      () => {},
    );
  });
}
