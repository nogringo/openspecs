import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

export type Db = PgDatabase<PgQueryResultHKT>;

/** How long a database that could not be opened is left alone before the next try. */
const RETRY_MS = 30_000;

/** Relative to where the server runs: `apps/web` in development, `/app` in the image. */
const MIGRATIONS = resolve(process.env.OPENSPECS_MIGRATIONS_DIR ?? "drizzle");

let failing = false;

/**
 * Said once when the database stops answering and once when it comes back, so a
 * long outage is two lines in the log rather than one per request.
 */
export const reportDatabase = (error: unknown): void => {
  if (error === null) {
    if (failing) console.error("Database reachable again");
    failing = false;
    return;
  }
  if (!failing) console.error("Database unreachable, serving from memory alone:", error);
  failing = true;
};

const openPostgres = async (url: string): Promise<Db> => {
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");
  // Bounded, so a database gone quiet holds up neither a page nor the queue of
  // events waiting to be kept.
  const pool = new Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  // An idle connection the server drops is reported here, and an unheard error
  // event would take the whole process down with it.
  pool.on("error", reportDatabase);
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
};

/** Postgres in WebAssembly, in a folder of its own, so development needs no server. */
const openPglite = async (dir: string): Promise<Db> => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  await mkdir(dir, { recursive: true });
  const db = drizzle({ client: new PGlite(dir) });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
};

const open = (): Promise<Db | null> => {
  const url = process.env.DATABASE_URL;
  if (url) return openPostgres(url);
  if (process.env.NODE_ENV === "development") {
    return openPglite(process.env.OPENSPECS_DATA_DIR ?? ".data/pglite");
  }
  return Promise.resolve(null);
};

let opened: Promise<Db | null> | null = null;
let failedAt = 0;

/**
 * The database, migrated, or null when there is none to use. Nothing here can
 * stop a page from rendering: without a database it is drawn from the corpus in
 * memory alone, with no names and no relay lists.
 * Without `DATABASE_URL`, only development gets one.
 */
export const database = (now = Date.now()): Promise<Db | null> => {
  if (opened === null && now - failedAt >= RETRY_MS) {
    opened = open().then(
      (db) => {
        if (db !== null) reportDatabase(null);
        return db;
      },
      (error: unknown) => {
        reportDatabase(error);
        failedAt = Date.now();
        opened = null;
        return null;
      },
    );
  }
  return opened ?? Promise.resolve(null);
};
