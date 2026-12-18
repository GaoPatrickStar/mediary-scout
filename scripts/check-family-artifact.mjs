import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const [rootArg, mode] = process.argv.slice(2);
if (!rootArg || !["0", "1"].includes(mode)) throw new Error("Usage: check-family-artifact.mjs ROOT 0|1");
const needles = ["MEDIA_TRACK_CANDIDATE_SKIP_SHARE_REVOKE_NOTIFY", "X-Scout-Candidate-Fault", "skip-share-revoke-notify"];
const root = path.resolve(rootArg);
const counts = new Map(needles.map(needle => [needle, 0]));
const visited = new Set();
async function scan(directory) {
  for (const entry of await readdir(directory)) {
    const target = path.join(directory, entry);
    const resolved = await realpath(target);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error("Artifact symlink escapes runner root");
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    const stat = await lstat(resolved);
    if (stat.isDirectory()) {
      await scan(resolved);
    } else if (stat.isFile()) {
      const content = await readFile(resolved);
      for (const needle of needles) if (content.includes(Buffer.from(needle))) counts.set(needle, counts.get(needle) + 1);
    }
  }
}
await scan(root);
for (const [needle, count] of counts) {
  if ((mode === "0" && count !== 0) || (mode === "1" && count === 0)) throw new Error(`Artifact mode mismatch: ${needle}, files=${count}`);
}
console.info(JSON.stringify({ event: "family_artifact_literal_check", mode: mode === "1" ? "candidate" : "release", counts: Object.fromEntries(counts) }));
