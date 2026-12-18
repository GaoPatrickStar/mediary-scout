import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

export class FamilyMigrationError extends Error {
  constructor(outcome, phase, cause) {
    super(outcome === "unknown" ? "Family migration outcome unknown; verify schema version before retry" : "Family migration not committed", { cause });
    this.name = "FamilyMigrationError";
    this.outcome = outcome;
    this.phase = phase;
    // The caller owns the reserved connection. Never return an uncertain client
    // to the pool as healthy, and never print its connection string or raw cause.
    this.discardConnection = outcome === "unknown";
  }
}
function isConnectionFailure(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return typeof code !== "string" || code.startsWith("08") || code.startsWith("57P") ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND"].includes(code);
}

// Called only by the authorized, one-shot migration runner, never on app boot.
// The caller supplies the exact candidate DB connection; there is no default.
export async function applyFamilyMigration({ dialect, connection, direction }) {
  if (!["postgres", "sqlite"].includes(dialect) || !["up", "down"].includes(direction)) {
    throw new Error("Invalid family migration dialect or direction");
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
      phase = "commit"; // Set BEFORE sending COMMIT: acknowledgement may be lost.
      await connection.query("COMMIT");
      return { outcome: "committed", direction, dialect };
    } catch (error) {
      // COMMIT sent or connection failure: no blind ROLLBACK can prove outcome.
      if (phase === "commit" || isConnectionFailure(error)) {
        throw new FamilyMigrationError("unknown", phase, error);
      }
      if (!began) throw new FamilyMigrationError("not_committed", phase, error);
      try { await connection.query("ROLLBACK"); }
      catch (rollbackError) { throw new FamilyMigrationError("unknown", "rollback", rollbackError); }
      throw new FamilyMigrationError("not_committed", phase, error);
    }
  }
  if (connection.inTransaction) throw new Error("SQLite migration needs its own transaction");
  connection.pragma("foreign_keys = ON");
  connection.pragma("busy_timeout = 1000");
  const version = connection.prepare("SELECT sqlite_version() AS version").get().version.split(".").map(Number);
  if (version[0] < 3 || (version[0] === 3 && version[1] < 35)) throw new Error("SQLite >= 3.35 required");
  if (connection.pragma("foreign_keys", { simple: true }) !== 1) throw new Error("SQLite foreign keys not enabled");
  let phase = "begin";
  try {
    connection.exec("BEGIN IMMEDIATE");
    phase = "migration";
    connection.exec("CREATE TABLE IF NOT EXISTS family_schema_migrations (version text NOT NULL PRIMARY KEY, applied_at text NOT NULL)");
    const applied = connection.prepare("SELECT 1 FROM family_schema_migrations WHERE version=?").get("family-v1");
    if ((direction === "up" && !applied) || (direction === "down" && applied)) {
      connection.exec(sql);
      if (direction === "up") {
        connection.prepare("INSERT INTO family_schema_migrations(version,applied_at) VALUES (?,?)").run("family-v1", new Date().toISOString());
      } else {
        connection.prepare("DELETE FROM family_schema_migrations WHERE version=?").run("family-v1");
      }
    }
    phase = "commit";
    connection.exec("COMMIT");
    return { outcome: "committed", direction, dialect };
  } catch (error) {
    if (phase === "commit") throw new FamilyMigrationError("unknown", phase, error);
    if (connection.inTransaction) {
      try { connection.exec("ROLLBACK"); }
      catch (rollbackError) { throw new FamilyMigrationError("unknown", "rollback", rollbackError); }
    }
    throw new FamilyMigrationError("not_committed", phase, error);
  }
}
