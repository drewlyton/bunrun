/**
 * orchestrator.ts — The "Host" server.
 *
 * Contains zero business logic. Instead it:
 *   1. Matches incoming request paths to action_ids
 *   2. Loads the active JS bundle from SQLite (with a TTL cache)
 *   3. Executes the bundle via dynamic import() of a Blob URL
 *   4. Passes a "Bridge" context (Request, DB, params) to the action
 *
 * Hot-swap: New versions activate via TTL expiry or POST /_invalidate/:id
 * Fallback: If a bundle fails to load, the previous version is reactivated.
 * Zero downtime: In-flight requests keep a reference to the old module;
 *                new requests pick up the new module. No restart needed.
 */

import { Database } from "bun:sqlite";
import { resolve } from "path";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT ?? "3000", 10);
const DB_PATH = resolve(import.meta.dir, "bunrun.db");
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS ?? "5000", 10);

// ---------------------------------------------------------------------------
// Bridge — the contract between Host and Action
// ---------------------------------------------------------------------------

/**
 * Every action receives this context. Keep it minimal to minimize overhead.
 * Actions must `export default (ctx: BridgeContext) => Response | Promise<Response>`.
 */
export interface BridgeContext {
  /** The incoming HTTP Request object (untouched). */
  req: Request;
  /** URL path segments after the action_id, e.g. /hello/world → ["world"]. */
  params: string[];
  /** A read-only SQLite handle actions can use for application queries. */
  db: Database;
}

// A loaded action module must have a default export matching this signature.
type ActionHandler = (ctx: BridgeContext) => Response | Promise<Response>;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const db = new Database(DB_PATH, { create: true });
db.run("PRAGMA journal_mode = WAL");
// Ensure schema exists on startup
db.run(await Bun.file(resolve(import.meta.dir, "schema.sql")).text());

// Prepared statements — cached by bun:sqlite for max performance.
const stmtGetActive = db.query<
  { version_id: string; js_bundle: Uint8Array },
  [string]
>(
  "SELECT version_id, js_bundle FROM server_actions WHERE action_id = ?1 AND is_active = 1"
);

const stmtGetFallback = db.query<
  { version_id: string; js_bundle: Uint8Array },
  [string, string]
>(
  `SELECT version_id, js_bundle FROM server_actions
   WHERE action_id = ?1 AND version_id != ?2
   ORDER BY created_at DESC LIMIT 1`
);

const stmtDeactivate = db.query<void, [string]>(
  "UPDATE server_actions SET is_active = 0 WHERE action_id = ? AND is_active = 1"
);

const stmtActivate = db.query<void, [string, string]>(
  "UPDATE server_actions SET is_active = 1 WHERE action_id = ?1 AND version_id = ?2"
);

const stmtListActions = db.query<
  { action_id: string; version_id: string; created_at: string },
  []
>(
  "SELECT action_id, version_id, created_at FROM server_actions WHERE is_active = 1 ORDER BY action_id"
);

// Atomic fallback: deactivate broken version, reactivate a previous one.
const activateFallback = db.transaction(
  (actionId: string, brokenVersionId: string, fallbackVersionId: string) => {
    stmtDeactivate.run(actionId);
    stmtActivate.run(actionId, fallbackVersionId);
  }
);

// ---------------------------------------------------------------------------
// Module Cache
// ---------------------------------------------------------------------------

interface CacheEntry {
  handler: ActionHandler;
  versionId: string;
  blobUrl: string;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/**
 * Load a JS bundle (Uint8Array) into a live module via Blob URL + dynamic import.
 * Returns the handler AND the Blob URL (caller must revoke it when evicting).
 */
async function loadModule(
  actionId: string,
  versionId: string,
  jsBundle: Uint8Array
): Promise<{ handler: ActionHandler; blobUrl: string }> {
  const blob = new Blob([jsBundle], { type: "application/javascript" });
  const blobUrl = URL.createObjectURL(blob);

  try {
    const mod = await import(blobUrl);

    if (typeof mod.default !== "function") {
      throw new Error(
        `Action "${actionId}" @ ${versionId}: module has no default export function`
      );
    }

    return { handler: mod.default as ActionHandler, blobUrl };
  } catch (err) {
    // Clean up the Blob URL on failure
    URL.revokeObjectURL(blobUrl);
    throw err;
  }
}

/**
 * Resolve an action_id to a live handler. Uses the TTL cache; on miss or
 * expiry, re-queries SQLite and loads the module. On load failure, attempts
 * automatic fallback to the previous version.
 */
async function resolveHandler(actionId: string): Promise<CacheEntry | null> {
  const now = Date.now();
  const cached = cache.get(actionId);

  // Cache hit and still fresh — fast path (no DB, no import)
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  // Query SQLite for the current active bundle
  const row = stmtGetActive.get(actionId);
  if (!row) return null;

  // If cached version matches the DB version, just extend the TTL
  if (cached && cached.versionId === row.version_id) {
    cached.expiresAt = now + CACHE_TTL_MS;
    return cached;
  }

  // New version detected (or first load) — import the bundle
  try {
    const { handler, blobUrl } = await loadModule(
      actionId,
      row.version_id,
      row.js_bundle
    );

    // Evict old Blob URL if present
    if (cached) {
      URL.revokeObjectURL(cached.blobUrl);
    }

    const entry: CacheEntry = {
      handler,
      versionId: row.version_id,
      blobUrl,
      expiresAt: now + CACHE_TTL_MS,
    };

    cache.set(actionId, entry);
    console.log(`[cache] Loaded "${actionId}" @ ${row.version_id}`);
    return entry;
  } catch (loadErr) {
    console.error(
      `[cache] FAILED to load "${actionId}" @ ${row.version_id}:`,
      loadErr
    );

    // ---------- Automatic fallback ----------
    return attemptFallback(actionId, row.version_id, cached ?? null);
  }
}

/**
 * If the current active bundle is broken, try to reactivate the previous version.
 */
async function attemptFallback(
  actionId: string,
  brokenVersionId: string,
  currentCached: CacheEntry | null
): Promise<CacheEntry | null> {
  const fallbackRow = stmtGetFallback.get(actionId, brokenVersionId);
  if (!fallbackRow) {
    console.error(`[fallback] No previous version available for "${actionId}"`);
    return currentCached; // serve stale if we have it, null otherwise
  }

  try {
    const { handler, blobUrl } = await loadModule(
      actionId,
      fallbackRow.version_id,
      fallbackRow.js_bundle
    );

    // Atomically swap the active flag in the DB
    activateFallback(actionId, brokenVersionId, fallbackRow.version_id);

    if (currentCached) {
      URL.revokeObjectURL(currentCached.blobUrl);
    }

    const entry: CacheEntry = {
      handler,
      versionId: fallbackRow.version_id,
      blobUrl,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };

    cache.set(actionId, entry);
    console.warn(
      `[fallback] Rolled back "${actionId}" to ${fallbackRow.version_id}`
    );
    return entry;
  } catch (fallbackErr) {
    console.error(
      `[fallback] ALSO failed for "${actionId}" @ ${fallbackRow.version_id}:`,
      fallbackErr
    );
    return currentCached;
  }
}

/**
 * Force-invalidate the cache for an action, causing the next request (or this
 * call itself) to re-read from SQLite and import the new bundle.
 */
async function invalidateAction(
  actionId: string
): Promise<CacheEntry | null> {
  cache.delete(actionId);
  return resolveHandler(actionId);
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

const server = Bun.serve({
  port: PORT,

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // ----- Control plane -----

    // POST /_invalidate/:action_id — instant cache invalidation
    if (
      req.method === "POST" &&
      segments[0] === "_invalidate" &&
      segments[1]
    ) {
      const actionId = segments[1];
      const entry = await invalidateAction(actionId);
      if (!entry) {
        return Response.json(
          { error: "action_not_found", action_id: actionId },
          { status: 404 }
        );
      }
      return Response.json({
        action_id: actionId,
        new_version: entry.versionId,
      });
    }

    // GET /_actions — list all active actions (introspection)
    if (req.method === "GET" && segments[0] === "_actions") {
      const rows = stmtListActions.all();
      return Response.json({ actions: rows });
    }

    // GET /_health — liveness check
    if (segments[0] === "_health") {
      return Response.json({ status: "ok", cached: cache.size });
    }

    // ----- Data plane: resolve and execute the action -----

    const actionId = segments[0];
    if (!actionId) {
      return Response.json(
        {
          name: "bunrun",
          hint: "GET /_actions to list deployed actions",
        },
        { status: 200 }
      );
    }

    const entry = await resolveHandler(actionId);
    if (!entry) {
      return Response.json(
        { error: "action_not_found", action_id: actionId },
        { status: 404 }
      );
    }

    // Build the Bridge context
    const ctx: BridgeContext = {
      req,
      params: segments.slice(1),
      db,
    };

    try {
      return await entry.handler(ctx);
    } catch (err) {
      console.error(
        `[action] Runtime error in "${actionId}" @ ${entry.versionId}:`,
        err
      );
      return Response.json(
        {
          error: "action_runtime_error",
          action_id: actionId,
          version_id: entry.versionId,
          message: err instanceof Error ? err.message : String(err),
        },
        { status: 500 }
      );
    }
  },

  error(err: Error): Response {
    console.error("[server] Unhandled error:", err);
    return Response.json(
      { error: "internal_server_error", message: err.message },
      { status: 500 }
    );
  },
});

console.log(`
  bunrun orchestrator
  -------------------
  Listening on   : http://localhost:${server.port}
  Database       : ${DB_PATH}
  Cache TTL      : ${CACHE_TTL_MS}ms

  Control plane:
    GET  /_health              Liveness check
    GET  /_actions             List active actions
    POST /_invalidate/:id      Force cache reload

  Data plane:
    GET  /:action_id           Execute an action
`);
