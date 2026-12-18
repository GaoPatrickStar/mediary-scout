import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Exported runner for the existing repository connection; no automatic DB target.
export async function applyFamilyMigration({ dialect, connection, direction }) {
  if (!["postgres", "sqlite"].includes(dialect) || !["up", "down"].includes(direction)) {
    throw new Error("Invalid family migration dialect or direction");
  }
  const base = path.dirname(fileURLToPath(import.meta.url));
  const sql = await readFile(path.join(base, `${dialect}.${direction}.sql`), "utf8");
  if (dialect === "postgres") {
    // Must be a reserved pg Client, not Pool.query: transaction uses one session.
    if (typeof connection.release !== "function") throw new Error("Reserved PostgreSQL client required");
    try { await connection.query(sql); } catch (error) {
      await connection.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    return;
  }
  // better-sqlite3 connection supplied by caller. It must not already be in a tx.
  if (connection.inTransaction) throw new Error("SQLite migration needs its own transaction");
  connection.pragma("foreign_keys = ON");
  connection.pragma("busy_timeout = 1000");
  const version = connection.prepare("SELECT sqlite_version() AS version").get().version.split(".").map(Number);
  if (version[0] < 3 || (version[0] === 3 && version[1] < 35)) throw new Error("SQLite >= 3.35 required");
  if (connection.pragma("foreign_keys", { simple: true }) !== 1) throw new Error("SQLite foreign keys not enabled");
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.exec("CREATE TABLE IF NOT EXISTS family_schema_migrations (version text PRIMARY KEY, applied_at text NOT NULL)");
    const applied = connection.prepare("SELECT 1 FROM family_schema_migrations WHERE version=?").get("family-v1");
    if ((direction === "up" && !applied) || (direction === "down" && applied)) {
      connection.exec(sql);
      if (direction === "up") {
        connection.prepare("INSERT INTO family_schema_migrations(version,applied_at) VALUES (?,?)").run("family-v1", new Date().toISOString());
      } else {
        connection.prepare("DELETE FROM family_schema_migrations WHERE version=?").run("family-v1");
      }
    }
    connection.exec("COMMIT");
  } catch (error) {
    if (connection.inTransaction) connection.exec("ROLLBACK");
    throw error;
  }
}
