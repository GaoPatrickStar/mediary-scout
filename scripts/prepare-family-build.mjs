import { cp, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

// This program prepares compiler input, not a deploy or migration entry point.
const [sourceArg, outputArg, mode] = process.argv.slice(2);
if (!sourceArg || !outputArg || !["0", "1"].includes(mode)) {
  throw new Error("Usage: prepare-family-build.mjs SOURCE EMPTY_OUTPUT 0|1");
}
const source = path.resolve(sourceArg);
const output = path.resolve(outputArg);
if (source === output || output.startsWith(source + path.sep) || source.startsWith(output + path.sep)) {
  throw new Error("Build source/output must be disjoint");
}
await mkdir(output, { recursive: true });
if ((await readdir(output)).length !== 0) throw new Error("Build output must be empty");
const required = ["package.json", "package-lock.json", "tsconfig.json", "apps", "packages", "scripts", "migrations"];
const excluded = new Set([".git", "node_modules", ".next", "dist", "backups", "data", "candidate-family-share"]);
async function allowed(entry) {
  const relative = path.relative(source, entry);
  if (relative.split(path.sep).some(part => excluded.has(part) || part === ".env" || part.startsWith(".env.") || part === ".access-password")
    || /\.(?:sqlite(?:3)?|db|log|jsonl|bak)$/i.test(relative)) return false;
  if ((await lstat(entry)).isSymbolicLink()) throw new Error("Build source may not contain symlinks");
  return true;
}
for (const entry of required) {
  await cp(path.join(source, entry), path.join(output, entry), { recursive: true, dereference: false,
    filter: allowed });
}
// No deploy/ or candidate template exists in release compiler input.
const adapter = path.join(output, "apps/web/lib/family-share-notify.ts");
if (mode === "1") {
  await cp(path.join(source, "deploy/candidate-family-share/family-share-notify.ts.txt"), adapter);
}
const text = await readFile(adapter, "utf8");
const needles = ["MEDIA_TRACK_CANDIDATE_SKIP_SHARE_REVOKE_NOTIFY", "X-Scout-Candidate-Fault", "skip-share-revoke-notify"];
for (const needle of needles) {
  if (text.includes(needle) !== (mode === "1")) throw new Error("Selected adapter inconsistent with build mode");
}
// Prepare/check tools themselves must never be traced into the standalone output.
await writeFile(path.join(output, "FAMILY_BUILD_MODE"), mode === "1" ? "candidate\n" : "release\n");
console.info(JSON.stringify({ event: "family_build_context_prepared", mode: mode === "1" ? "candidate" : "release" }));
