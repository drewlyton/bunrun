/**
 * deployer.ts — CLI tool to bundle a TypeScript action and deploy it to SQLite.
 *
 * Usage:
 *   bun run deployer.ts <action_id> <path/to/action.ts> [--server http://localhost:3000]
 *
 * What it does:
 *   1. Bundles the TS file into a single minified ESM string using Bun.build
 *   2. Atomically inserts the bundle into SQLite, deactivating any prior version
 *   3. Optionally pings the running orchestrator to invalidate its cache immediately
 */

import { Database } from "bun:sqlite";
import { resolve } from "path";
import { createHash } from "crypto";

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

function usage(): never {
  console.error(
    "Usage: bun run deployer.ts <action_id> <path/to/action.ts> [--server <url>]"
  );
  process.exit(1);
}

if (args.length < 2) usage();

const actionId = args[0];
const filePath = resolve(args[1]);
const serverFlagIdx = args.indexOf("--server");
const serverUrl =
  serverFlagIdx !== -1 ? args[serverFlagIdx + 1] : "http://localhost:3000";

// ---------------------------------------------------------------------------
// 1. Bundle the TypeScript file
// ---------------------------------------------------------------------------

console.log(`Bundling ${filePath} ...`);

const buildResult = await Bun.build({
  entrypoints: [filePath],
  target: "bun",
  format: "esm",
  minify: true,
  // No outdir — output stays in-memory
});

if (!buildResult.success) {
  console.error("Build failed:");
  for (const log of buildResult.logs) {
    console.error("  ", log);
  }
  process.exit(1);
}

const jsText = await buildResult.outputs[0].text();
const jsBundle = Buffer.from(jsText, "utf-8");

// Version ID: first 12 chars of the SHA-256 content hash (deterministic)
const versionId = createHash("sha256")
  .update(jsBundle)
  .digest("hex")
  .slice(0, 12);

console.log(
  `  Bundle size : ${jsBundle.byteLength} bytes (minified ESM)`
);
console.log(`  Version ID  : ${versionId}`);

// ---------------------------------------------------------------------------
// 2. Atomic deploy to SQLite
// ---------------------------------------------------------------------------

const DB_PATH = resolve(import.meta.dir, "bunrun.db");
const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");

// Ensure schema exists (idempotent)
db.run(await Bun.file(resolve(import.meta.dir, "schema.sql")).text());

const deploy = db.transaction(() => {
  // Deactivate the current active version for this action (if any)
  db.run(
    "UPDATE server_actions SET is_active = 0 WHERE action_id = ? AND is_active = 1",
    [actionId]
  );

  // Insert the new version as active
  db.run(
    `INSERT INTO server_actions (action_id, version_id, js_bundle, is_active)
     VALUES (?, ?, ?, 1)
     ON CONFLICT (action_id, version_id) DO UPDATE SET
       js_bundle = excluded.js_bundle,
       is_active = 1`,
    [actionId, versionId, jsBundle]
  );
});

deploy();
db.close();

console.log(`  Deployed "${actionId}" @ ${versionId}`);

// ---------------------------------------------------------------------------
// 3. Signal the orchestrator to invalidate its cache (best-effort)
// ---------------------------------------------------------------------------

try {
  const res = await fetch(`${serverUrl}/_invalidate/${actionId}`, {
    method: "POST",
  });
  if (res.ok) {
    const body = await res.json() as { action_id: string; new_version: string };
    console.log(`  Cache invalidated -> now serving ${body.new_version}`);
  } else {
    console.log(
      `  Server returned ${res.status} — cache will refresh on next TTL cycle.`
    );
  }
} catch {
  console.log(
    "  Orchestrator not reachable — cache will refresh on next TTL cycle."
  );
}

console.log(`\n  curl http://localhost:3000/${actionId}`);
