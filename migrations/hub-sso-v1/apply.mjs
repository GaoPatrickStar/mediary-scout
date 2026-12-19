import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

export class HubMigrationError extends Error {
  constructor(outcome, phase, cause) {
    super(outcome === "unknown" ? "HUB migration outcome unknown; verify schema version before retry" : "HUB migration not committed", { cause });
    this.name = "HubMigrationError";
    this.outcome = outcome;
    this.phase = phase;
    this.discardConnection = outcome === "unknown";
  }
}
function isConnectionFailure(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return typeof code !== "string" || code.startsWith("08") || code.startsWith("57P") ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND"].includes(code);
}

export async function applyHubMigration({ dialect, connection, direction }) {
  if (!["postgres", "sqlite"].includes(dialect) || !["up", "down"].includes(direction)) {
    throw new Error("Invalid hub migration dialect or direction");
  }
  const base = path.dirname(fileURLToPath(import.meta.url));
  const sql = await readFile(path.join(base, `${dialect}.${direction}.sql`), "utf8");
  if (dialect === "postgres") {
    if (typeof connection.release !== "function") throw new Error("Reserved PostgreSQL client required");
    let phase = "begin";
    let began = false;
    try {
      await connection.query("BEGIN");
      began = true;
      phase = "migration";
      await connection.query(sql);
      phase = "commit";
      await connection.query("COMMIT");
      return { outcome: "committed", direction, dialect };
    } catch (error) {
      if (phase === "commit" || isConnectionFailure(error)) throw new HubMigrationError("unknown", phase, error);
      if (!began) throw new HubMigrationError("not_committed", phase, error);
      try { await connection.query("ROLLBACK"); }
      catch (rollbackError) { throw new HubMigrationError("unknown", "rollback", rollbackError); }
      throw new HubMigrationError("not_committed", phase, error);
    }
  }
  if (connection.inTransaction) throw new Error("SQLite migration needs its own transaction");
  connection.pragma("foreign_keys = ON");
  connection.pragma("busy_timeout = 1000");
  let phase = "begin";
  try {
    connection.exec("BEGIN IMMEDIATE");
    phase = "migration";
    connection.exec(sql);
    phase = "commit";
    connection.exec("COMMIT");
    return { outcome: "committed", direction, dialect };
  } catch (error) {
    if (phase === "commit") throw new HubMigrationError("unknown", phase, error);
    if (connection.inTransaction) {
      try { connection.exec("ROLLBACK"); }
      catch (rollbackError) { throw new HubMigrationError("unknown", "rollback", rollbackError); }
    }
    throw new HubMigrationError("not_committed", phase, error);
  }
}
