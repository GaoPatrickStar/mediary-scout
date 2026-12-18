import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import type { Worker } from "node:worker_threads";

/** Dedicated connections: importing this module never opens a database or migrates it. */
export interface FamilySql {
  readonly dialect: "postgres" | "sqlite";
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface FamilyStore {
  readonly dialect: FamilySql["dialect"];
  /** One-second end-to-end deadline, including initialization and connection/queue wait. */
  read<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T>;
  transaction<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T>;
}

export class TransactionFailure extends Error {
  constructor(
    public readonly outcome: "unknown" | "not_committed",
    cause: unknown,
  ) {
    super("Family transaction failed", { cause });
    this.name = "TransactionFailure";
  }
}

class AuthorizationReadTimeout extends Error {
  constructor() {
    super("Family authorization read deadline exceeded");
    this.name = "AuthorizationReadTimeout";
  }
}

const READ_BUDGET_MS = 1_000;
const requireFromHere = createRequire(import.meta.url);

function confirmedPostgresSqlError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = String(error.code);
  // SQLSTATE connection failures and server shutdowns are not commit acknowledgments.
  return /^[0-9A-Z]{5}$/.test(code) && !code.startsWith("08") &&
    !["57P01", "57P02", "57P03", "58030"].includes(code);
}

function confirmedSqliteSqlError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return /^SQLITE_(CONSTRAINT|BUSY|LOCKED|ERROR|MISMATCH|RANGE|TOOBIG|READONLY)(_|$)/.test(String(error.code));
}

class ReadDeadline {
  readonly end = performance.now() + READ_BUDGET_MS;
  expired = false;
  remaining(): number {
    const remaining = Math.ceil(this.end - performance.now());
    if (this.expired || remaining <= 0) throw new AuthorizationReadTimeout();
    return remaining;
  }
  async run<T>(fn: () => Promise<T>, abort: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.expired = true;
        abort();
        reject(new AuthorizationReadTimeout());
      }, this.remaining());
    });
    try {
      const value = await Promise.race([Promise.resolve().then(fn), timeout]);
      this.remaining();
      return value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

class PostgresFamilyStore implements FamilyStore {
  readonly dialect = "postgres" as const;
  private poolPromise: Promise<Pool> | undefined;
  constructor(private readonly connectionString: string) {}

  private pool(): Promise<Pool> {
    if (!this.poolPromise) {
      this.poolPromise = import("pg").then((module) => {
        const pool = new module.Pool({
          connectionString: this.connectionString,
          max: 8,
          connectionTimeoutMillis: 1_000,
          idleTimeoutMillis: 30_000,
          application_name: "media-track-family-v1",
        });
        // An idle client's failure must not crash Node or leak credentials via logs.
        pool.on("error", () => {});
        return pool;
      }).catch((error: unknown) => {
        this.poolPromise = undefined;
        throw error;
      });
    }
    return this.poolPromise;
  }

  read<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T> {
    const deadline = new ReadDeadline();
    let client: PoolClient | undefined;
    let released = false;
    let active = true;
    const release = (destroy: boolean) => {
      if (client && !released) {
        released = true;
        client.release(destroy);
      }
    };
    return deadline.run(async () => {
      try {
        const pool = await this.pool();
        deadline.remaining();
        client = await pool.connect();
        if (deadline.expired) { release(true); throw new AuthorizationReadTimeout(); }
        deadline.remaining();
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
        await client.query("SELECT set_config('statement_timeout', $1, true)", [`${deadline.remaining()}ms`]);
        const tx: FamilySql = {
          dialect: this.dialect,
          query: async <R extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => {
            if (!active) throw new AuthorizationReadTimeout();
            deadline.remaining();
            const result = await client!.query<R>(sql, [...params]);
            deadline.remaining();
            return result.rows;
          },
        };
        const result = await fn(tx);
        deadline.remaining();
        active = false;
        await client.query("COMMIT");
        deadline.remaining();
        release(false);
        return result;
      } catch (error) {
        // A read is READ ONLY. Destroying it cancels in-flight SQL and releases all locks.
        release(true);
        throw error;
      } finally {
        active = false;
      }
    }, () => { active = false; release(true); });
  }

  async transaction<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T> {
    let client: PoolClient | undefined;
    let phase: "acquiring" | "working" | "commit_sent" | "committed" = "acquiring";
    let destroy = false;
    let active = false;
    try {
      client = await (await this.pool()).connect();
      phase = "working";
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query("SET LOCAL statement_timeout = '10s'");
      active = true;
      const tx: FamilySql = {
        dialect: this.dialect,
        query: async <R extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => {
          if (!active) throw new Error("Family transaction is closed");
          return (await client!.query<R>(sql, [...params])).rows;
        },
      };
      const result = await fn(tx);
      active = false;
      // Set BEFORE handing COMMIT to the driver. No rollback can erase an unknown commit.
      phase = "commit_sent";
      const committed = await client.query("COMMIT");
      if (committed.command !== "COMMIT") {
        // PostgreSQL acknowledges an aborted transaction's COMMIT as ROLLBACK.
        // This can happen if a trusted callback catches a failed SQL statement.
        throw Object.assign(new Error("Transaction was explicitly rolled back"), { code: "25P02" });
      }
      phase = "committed";
      return result;
    } catch (error) {
      active = false;
      if (!client || (phase === "commit_sent" && !confirmedPostgresSqlError(error))) {
        destroy = true;
        throw new TransactionFailure("unknown", error);
      }
      try {
        await client.query("ROLLBACK");
      } catch {
        destroy = true;
        throw new TransactionFailure("unknown", error);
      }
      throw new TransactionFailure("not_committed", error);
    } finally {
      active = false;
      client?.release(destroy);
    }
  }
}

/** Rewrite only SQL parameter tokens, not quoted strings/identifiers or comments. */
function sqliteParameters(sql: string, params: readonly unknown[]): { sql: string; bindings: Record<string, unknown> } {
  const bindings: Record<string, unknown> = {};
  let output = "";
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const end = char === "[" ? "]" : char;
      output += char;
      index += 1;
      while (index < sql.length) {
        const current = sql[index++]!;
        output += current;
        if (current === end) {
          if (sql[index] === end && end !== "]") { output += sql[index++]!; }
          else break;
        }
      }
    } else if (char === "-" && next === "-") {
      const end = sql.indexOf("\n", index);
      const stop = end < 0 ? sql.length : end;
      output += sql.slice(index, stop);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", index + 2);
      const stop = end < 0 ? sql.length : end + 2;
      output += sql.slice(index, stop);
      index = stop;
    } else if (char === "$" && next && /[0-9]/.test(next)) {
      const token = /^\$([0-9]+)/.exec(sql.slice(index))!;
      const ordinal = Number(token[1]); // Parameter indexes, never BIGINT grant versions.
      if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > params.length) {
        throw new Error("Invalid SQL parameter index");
      }
      const value = params[ordinal - 1];
      if (value === undefined) throw new Error("Undefined SQL parameter");
      bindings[`p${ordinal}`] = typeof value === "boolean" ? (value ? 1 : 0) : value;
      output += `@p${ordinal}`;
      index += token[0].length;
    } else {
      output += char;
      index += 1;
    }
  }
  return { sql: output, bindings };
}

// better-sqlite3 is synchronous. Put it on a dedicated worker so a busy native
// call cannot block the one-second authorization deadline on Node's main thread.
// There is ONE worker connection and ONE queue for every read and transaction.
const SQLITE_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
let db;
try {
  const Database = require(workerData.driver);
  db = new Database(workerData.path, { fileMustExist: workerData.path !== ':memory:', timeout: 1000 });
  db.defaultSafeIntegers(true);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 1000');
  parentPort.postMessage({ ready: true });
} catch (error) {
  parentPort.postMessage({ ready: false, error: { message: error.message, code: error.code } });
}
parentPort.on('message', ({ id, action, sql, bindings, budget }) => {
  try {
    if (!db) throw new Error('SQLite connection unavailable');
    db.pragma('busy_timeout = ' + Math.max(1, Math.min(1000, budget || 1000)));
    let rows = [];
    if (action === 'beginRead') { db.pragma('query_only = ON'); db.exec('BEGIN'); }
    else if (action === 'beginWrite') { db.pragma('query_only = OFF'); db.exec('BEGIN IMMEDIATE'); }
    else if (action === 'commit') { db.exec('COMMIT'); db.pragma('query_only = OFF'); }
    else if (action === 'rollback') { db.exec('ROLLBACK'); db.pragma('query_only = OFF'); }
    else if (action === 'query') {
      const statement = db.prepare(sql);
      if (statement.reader) rows = statement.all(bindings);
      else statement.run(bindings);
    } else throw new Error('Unknown SQLite action');
    parentPort.postMessage({ id, rows });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
`;

type WorkerReply = { ready?: boolean; id?: number; rows?: Record<string, unknown>[]; error?: { message: string; code?: string } };
type PendingReply = { resolve: (rows: Record<string, unknown>[]) => void; reject: (error: unknown) => void };

class SqliteLink {
  private stopped = false;
  private sequence = 0;
  private pending = new Map<number, PendingReply>();
  private readonly workerPromise: Promise<Worker>;

  constructor(path: string) {
    this.workerPromise = import("node:worker_threads").then(({ Worker: WorkerConstructor }) => new Promise<Worker>((resolve, reject) => {
      if (this.stopped) { reject(new AuthorizationReadTimeout()); return; }
      // Resolving/loading the driver and opening the configured file happen lazily.
      const worker = new WorkerConstructor(SQLITE_WORKER_SOURCE, {
        eval: true,
        workerData: { path, driver: requireFromHere.resolve("better-sqlite3") },
      });
      const fail = (error: unknown) => {
        this.stopped = true;
        reject(error);
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
        void worker.terminate();
      };
      worker.on("message", (reply: WorkerReply) => {
        if (reply.ready !== undefined) {
          if (this.stopped) { void worker.terminate(); reject(new AuthorizationReadTimeout()); }
          else if (reply.ready) resolve(worker);
          else fail(Object.assign(new Error(reply.error?.message ?? "SQLite initialization failed"), { code: reply.error?.code }));
          return;
        }
        const pending = reply.id === undefined ? undefined : this.pending.get(reply.id);
        if (!pending) return;
        this.pending.delete(reply.id!);
        if (reply.error) pending.reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
        else pending.resolve(reply.rows ?? []);
      });
      worker.on("error", fail);
      worker.on("exit", () => fail(new Error("SQLite worker connection lost")));
    }));
    // Aborted initialization may finish after its caller's deadline.
    void this.workerPromise.catch(() => {});
  }

  async call(action: string, sql = "", bindings: Record<string, unknown> = {}, budget = 1_000): Promise<Record<string, unknown>[]> {
    const worker = await this.workerPromise;
    if (this.stopped) throw new Error("SQLite connection is closed");
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject });
      try { worker.postMessage({ id, action, sql, bindings, budget }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  stop(): void {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.reject(new Error("SQLite connection is closed"));
    this.pending.clear();
    void this.workerPromise.then((worker) => worker.terminate(), () => {});
  }
}

class SqliteFamilyStore implements FamilyStore {
  readonly dialect = "sqlite" as const;
  private tail: Promise<void> = Promise.resolve();
  private link: SqliteLink | undefined;
  constructor(private readonly path: string) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(fn);
    this.tail = task.then(() => {}, () => {});
    return task;
  }
  private connection(): SqliteLink { return this.link ??= new SqliteLink(this.path); }
  private discard(link: SqliteLink): void {
    if (this.link === link) this.link = undefined;
    link.stop();
  }

  read<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T> {
    const deadline = new ReadDeadline();
    let link: SqliteLink | undefined;
    let active = true;
    return deadline.run(() => this.enqueue(async () => {
      // Expired queued reads never start a transaction or touch the connection.
      deadline.remaining();
      link = this.connection();
      try {
        await link.call("beginRead", "", {}, deadline.remaining());
        const tx: FamilySql = {
          dialect: this.dialect,
          query: async <R extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => {
            if (!active) throw new AuthorizationReadTimeout();
            const rewritten = sqliteParameters(sql, params);
            const rows = await link!.call("query", rewritten.sql, rewritten.bindings, deadline.remaining());
            deadline.remaining();
            return rows as R[];
          },
        };
        const result = await fn(tx);
        deadline.remaining();
        active = false;
        await link.call("commit", "", {}, deadline.remaining());
        deadline.remaining();
        return result;
      } catch (error) {
        // Reads are query_only. Discarding a worker cannot commit a mutation.
        this.discard(link);
        throw error;
      } finally { active = false; }
    }), () => { active = false; if (link) this.discard(link); });
  }

  transaction<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const link = this.connection();
      let active = false;
      let phase: "begin" | "working" | "commit_sent" = "begin";
      try {
        await link.call("beginWrite");
        phase = "working";
        active = true;
        const tx: FamilySql = {
          dialect: this.dialect,
          query: async <R extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => {
            if (!active) throw new Error("Family transaction is closed");
            const rewritten = sqliteParameters(sql, params);
            return await link.call("query", rewritten.sql, rewritten.bindings) as R[];
          },
        };
        const result = await fn(tx);
        active = false;
        phase = "commit_sent";
        await link.call("commit");
        return result;
      } catch (error) {
        active = false;
        if (phase === "begin" && confirmedSqliteSqlError(error)) {
          // BEGIN IMMEDIATE was explicitly rejected; no transaction was opened.
          this.discard(link);
          throw new TransactionFailure("not_committed", error);
        }
        if (phase === "begin" || (phase === "commit_sent" && !confirmedSqliteSqlError(error))) {
          this.discard(link);
          throw new TransactionFailure("unknown", error);
        }
        try { await link.call("rollback"); }
        catch { this.discard(link); throw new TransactionFailure("unknown", error); }
        throw new TransactionFailure("not_committed", error);
      } finally { active = false; }
    });
  }
}

let singleton: FamilyStore | undefined;

export function getFamilyStore(): FamilyStore {
  if (singleton) return singleton;
  // Match the existing workflow's desktop-vs-Postgres selection, without importing
  // that repository (which may initialize schema/seed accounts).
  const sqlitePath = process.env.MEDIA_TRACK_SQLITE_PATH?.trim();
  const postgresUrl = process.env.MEDIA_TRACK_POSTGRES_URL?.trim();
  if (sqlitePath) singleton = new SqliteFamilyStore(sqlitePath);
  else if (postgresUrl) singleton = new PostgresFamilyStore(postgresUrl);
  else throw new Error("An existing family database must be explicitly configured");
  return singleton;
}
