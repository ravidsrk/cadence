import { pendingMigrations } from "../../scripts/migration-plan.mjs";

const boardCacheGenerations = new WeakMap<object, number>();

/** Monotonic per-connection cache epoch incremented on profile/suppression writes. */
export function getBoardCacheGeneration(sql: object): number {
  return boardCacheGenerations.get(sql) ?? 0;
}

/** Invalidate cached board aggregate summaries for `sql` after any profile mutation. */
export function invalidateBoardCache(sql: object): void {
  boardCacheGenerations.set(sql, (boardCacheGenerations.get(sql) ?? 0) + 1);
}

/** Which database backend is active. */
export type DbSource = "neon" | "pglite";

// An empty/whitespace DATABASE_URL (an easy misconfig in deploy UIs) must mean
// "unset" — otherwise production would silently run on the PGLite fallback.
const rawDatabaseUrl =
  typeof process !== "undefined" ? process.env.DATABASE_URL : undefined;
const databaseUrl =
  rawDatabaseUrl && rawDatabaseUrl.trim() ? rawDatabaseUrl : undefined;

/**
 * Active backend: real **Neon** when `DATABASE_URL` is set (deployed / configured
 * sandbox), otherwise a local embedded **PGLite** (Postgres compiled to WASM) so
 * the app has a working database even with nothing configured — the live preview
 * included. Swap in Neon later by just setting `DATABASE_URL`; no code changes.
 */
export const dbSource: DbSource = databaseUrl ? "neon" : "pglite";

/**
 * True when running in a production deployment environment where ephemeral
 * in-memory PGLite must NOT silently back the shared leaderboard or cron runs.
 */
export function isDurableStorageRequired(
  env: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): boolean {
  if (env.CADENCE_ALLOW_EPHEMERAL_DB === "true") return false;
  if (env.CADENCE_REQUIRE_POSTGRES === "true") return true;
  return env.VERCEL_ENV === "production";
}

/**
 * Assert that durable Postgres storage is configured when running in production.
 * Local dev, preview deployments, and tests continue to use PGLite cleanly.
 */
export function assertDurableProductionStorage(
  env: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): void {
  const url = env.DATABASE_URL?.trim();
  if (!url && isDurableStorageRequired(env)) {
    throw new Error(
      "DATABASE_URL is required in production so the shared leaderboard and indexer do not silently run on ephemeral PGLite. Set DATABASE_URL to a durable PostgreSQL connection string (or set CADENCE_ALLOW_EPHEMERAL_DB=true for a non-durable demo).",
    );
  }
}

export function getDbDiagnostics(): {
  source: DbSource;
  durable: boolean;
  productionRequiresDurable: boolean;
} {
  return {
    source: dbSource,
    durable: dbSource === "neon",
    productionRequiresDurable: isDurableStorageRequired(),
  };
}

/**
 * Minimal shared SQL surface, satisfied by both Neon and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects, and
 * `.transaction()` executes a callback on one dedicated connection / ACID tx:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 *   const claimed = await sql.transaction(async (tx) => ...);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;
type RunTx = <T>(fn: (tx: Sql) => Promise<T>) => Promise<T>;

/** Wrap a query runner in the tagged-template + `.query()` + `.transaction()` `Sql` surface. */
function toSql(run: Run, runTx: RunTx): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  sql.transaction = runTx;
  return sql;
}

function createNeonSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({ connectionString: databaseUrl });
    pool.on("error", (err) => {
      console.error("[db] Idle pool client error:", err);
    });
    const runPool: Run = async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    };
    const runTx: RunTx = async <T>(fn: (tx: Sql) => Promise<T>) => {
      const client = await pool.connect();
      const txSql = toSql(
        async <R>(text: string, params: unknown[]) => {
          const res = await client.query(text, params);
          return res.rows as R[];
        },
        // Nested transaction calls reuse the same active client transaction.
        async <R>(nested: (tx: Sql) => Promise<R>) => nested(txSql),
      );
      try {
        await client.query("BEGIN");
        const out = await fn(txSql);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error if rollback fails on dead connection.
        }
        throw err;
      } finally {
        client.release();
      }
    };
    return toSql(runPool, runTx);
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  globalRef.__pgliteInstance__ ??= (async () => {
    // Keep PGLite external to the Nitro serverless bundle so Node resolves its
    // sibling `pglite.data` and `pglite.wasm` assets from node_modules in dev
    // and `vite preview`, while keeping production Vercel bundles slim when
    // backed by Neon (`DATABASE_URL`).
    const pglitePkg = "@electric-sql/pglite";
    const { PGlite } = (await import(
      /* @vite-ignore */ pglitePkg
    )) as typeof import("@electric-sql/pglite");
    const dataDir =
      typeof process !== "undefined" && process.env.PGLITE_DATA_DIR?.trim()
        ? process.env.PGLITE_DATA_DIR.trim()
        : undefined;
    const pg = new PGlite({
      ...(dataDir ? { dataDir } : {}),
      parsers: {
        [OID_INT8]: Number,
        [OID_DATE]: identity,
        [OID_INTERVAL]: identity,
      },
    });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  const migrate = async (): Promise<void> => {
    const migrations = import.meta.glob("/migrations/*.sql", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const doneRows = await pg.query<{ name: string }>(
      "select name from _migrations",
    );
    const done = doneRows.rows.map((r) => r.name);
    for (const { name, path } of pendingMigrations(Object.keys(migrations), done)) {
      await pg.transaction(async (tx) => {
        await tx.exec(migrations[path]);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined)
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(
    async <T>(text: string, params: unknown[]) => {
      const result = await pg.query<T>(text, params);
      return result.rows;
    },
    async <T>(fn: (tx: Sql) => Promise<T>) =>
      pg.transaction(async (pgTx) => {
        const txSql = toSql(
          async <R>(text: string, params: unknown[]) => {
            const result = await pgTx.query<R>(text, params);
            return result.rows;
          },
          async <R>(nested: (tx: Sql) => Promise<R>) => nested(txSql),
        );
        return fn(txSql);
      }),
  );
}

let sqlPromise: Promise<Sql> | null = null;

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  assertDurableProductionStorage();
  return dbSource === "neon" ? createNeonSql() : createPgliteSql();
}

export function getSql(): Promise<Sql> {
  sqlPromise ??= createSql().catch((err) => {
    sqlPromise = null;
    throw err;
  });
  return sqlPromise;
}

export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  if (dbSource !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

export function ensureDbReady(): Promise<void> {
  if (dbSource !== "pglite") return Promise.resolve();
  if (isDurableStorageRequired()) return Promise.resolve();
  return getSql().then(() => undefined);
}

const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined" && dbSource === "pglite" && !isDurableStorageRequired()) {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
  });
}
