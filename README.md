# bunrun

An experiment in treating server-side business logic as versionable data rather than deployed code.

## Motivation

Most server architectures couple business logic to the process that serves it. Deploying a new version of a function means restarting the server, draining connections, and coordinating across load balancers. The logic and the host are the same artifact.

This experiment asks: what if they weren't?

The idea is to store executable JavaScript bundles as BLOBs in a SQLite database, then have a thin "host" process that fetches and executes them on demand. The host contains no business logic. It is a runtime that reads code from a table and runs it. Deploying a new version of a function becomes an `INSERT` statement.

This is not a new idea. Stored procedures in relational databases, WebAssembly modules in SpacetimeDB, and server functions in Convex all explore some version of "logic lives next to data." bunrun is a minimal, single-machine prototype that tests one narrow slice of this design space: can Bun's native SQLite driver and dynamic `import()` support make this pattern practical with near-zero overhead, without reaching for containers, WASM runtimes, or external infrastructure?

## What it does

bunrun has three components:

**`schema.sql`** defines a `server_actions` table. Each row is a versioned JavaScript bundle. A partial unique index on `(action_id) WHERE is_active = 1` enforces at the database level that exactly one version of each action is active at any time.

**`deployer.ts`** is a CLI that takes a TypeScript file, bundles it into a single minified ESM string using `Bun.build` (entirely in-memory, nothing written to disk), and performs an atomic transaction to insert the new version and deactivate the old one. After the transaction commits, it sends an HTTP request to the running server to invalidate its cache.

**`orchestrator.ts`** is an HTTP server (`Bun.serve`) that maps request paths to action IDs, loads the active bundle from SQLite, converts it to a Blob URL, and calls `import()` to get a live ES module. The imported module's default export receives a "Bridge" context containing the original `Request` object, parsed path parameters, and a database handle. The server maintains a TTL-based in-memory cache so that the steady-state path involves no database queries and no dynamic imports -- just a function call.

```
# deploy an action
bun run deployer.ts hello-world actions/hello-world.ts

# start the server
bun run orchestrator.ts

# call it
curl http://localhost:3000/hello-world
```

## How hot-swapping works

When a new version is deployed while the server is running:

1. The deployer's SQLite transaction atomically swaps the `is_active` flag.
2. The deployer sends `POST /_invalidate/hello-world` to the server.
3. The server evicts the cached module, queries SQLite for the new bundle, imports it, and caches the result.
4. Any HTTP requests already in-flight continue executing against the old module's function reference. They are unaffected.
5. New requests use the new module.
6. The old module is garbage collected once no closures reference it.

No connections are dropped. No requests fail. The server process never restarts.

For cases where the invalidation HTTP request doesn't reach the server (server is behind a firewall, deployer is on a different machine, etc.), the TTL cache provides a fallback: the next request after the TTL expires will re-check SQLite and pick up the new version. Default TTL is 5 seconds.

## Error handling and automatic rollback

If a newly deployed bundle fails to load (syntax error, missing default export, import failure), the server:

1. Catches the error during `import()`.
2. Queries SQLite for the most recent previous version of that action.
3. Attempts to load the previous version.
4. If successful, atomically reactivates the previous version in the database and caches it.
5. Logs a warning. The action continues to serve traffic using the rolled-back version.

This was tested by deploying an action with no default export. The server detected the problem, rolled back to the previous version, and continued serving requests without interruption.

## The Bridge contract

Every action must export a default function with this signature:

```typescript
export default async function (ctx: BridgeContext): Promise<Response> {
  // ...
}

interface BridgeContext {
  req: Request;        // the raw HTTP Request
  params: string[];    // path segments after the action ID
  db: Database;        // bun:sqlite handle (read-only recommended)
}
```

The Bridge is intentionally minimal. The host passes existing objects by reference -- no serialization, no copying, no wrapper layers. The overhead of the Bridge is a single function call.

## What this doesn't do

This is a prototype exploring a specific mechanism, not a production framework. Notable limitations:

- **No isolation.** Actions run in the same thread and memory space as the host. A misbehaving action can crash the process. A production version of this idea would use Workers or WASM for sandboxing.
- **No authentication or authorization.** Any HTTP request can invoke any action.
- **Single-machine only.** There is no replication, no distributed coordination, no multi-node deployment story.
- **No streaming or WebSocket support.** Actions return a `Response` and that's it.
- **Module caching semantics.** Bun's `import()` may cache modules internally by URL. Each version gets a unique Blob URL, so this works in practice, but it's relying on behavior that isn't formally specified.

## Performance characteristics

| Path | DB queries | `import()` calls | Overhead |
|------|-----------|-------------------|----------|
| Cache hit (steady state) | 0 | 0 | ~1 function call |
| Cache miss, same version | 1 | 0 | 1 prepared statement |
| Cache miss, new version | 1 | 1 | 1 prepared statement + 1 dynamic import |
| First request to action | 1 | 1 | Same as above |

SQLite is configured with WAL mode, so the deployer's writes do not block the server's reads.

## File structure

```
bunrun/
  schema.sql          19 lines   Table DDL + partial unique index
  deployer.ts        130 lines   Bundle TS -> deploy to SQLite -> invalidate cache
  orchestrator.ts    370 lines   HTTP server, module cache, Bridge, fallback logic
  actions/
    hello-world.ts    31 lines   Sample action
  package.json        10 lines   Scripts
```

~550 lines of application code. No external dependencies beyond Bun's standard library.

## References and related work

**SpacetimeDB** ([spacetimedb.com](https://spacetimedb.com)) is the most direct conceptual ancestor of this experiment. SpacetimeDB describes itself as "a database that is also a server" -- application logic is compiled to WebAssembly modules that run inside the database host. The host/module separation is the same pattern bunrun explores: a stable runtime that loads and executes versioned code artifacts stored alongside the data. SpacetimeDB's architecture of a "Host" that manages "Databases" (each backed by a deployed module) maps closely to bunrun's orchestrator/action split. The key difference is scope: SpacetimeDB is a full database engine with WASM sandboxing, real-time subscriptions, and client-side state mirroring. bunrun borrows only the structural idea of logic-as-a-deployable-artifact and asks whether it works at the much smaller scale of a single Bun process with SQLite.

**Convex** ([convex.dev](https://convex.dev)) takes a related but different approach: server functions are TypeScript, the database is reactive, and the runtime automatically reruns queries when underlying data changes. Convex's insight that "queries are just TypeScript code running right in the database" resonates with this experiment, though Convex solves a much harder problem (transactional reactivity with client-side consistency guarantees). bunrun's Bridge concept -- passing a `Request` and a `Database` handle to a function loaded from storage -- is a stripped-down version of Convex's `ctx` object that mutation and query handlers receive. The Convex model also demonstrates that the "functions stored separately from the host" pattern scales to production workloads.

**Cloudflare Workers** and **Deno Deploy** both implement a model where user-provided JavaScript/WASM bundles are loaded and executed by a host runtime. Cloudflare Workers use V8 isolates for sandboxing; Deno Deploy uses its own isolate pool. bunrun's `import()` via Blob URL is a much simpler (and less safe) version of the same dispatch mechanism.

**SQLite as an application file format.** The idea of storing application artifacts in SQLite rather than on the filesystem is well-established. Richard Hipp (SQLite's author) has advocated for this pattern extensively. [D. Richard Hipp, "SQLite As An Application File Format"](https://www.sqlite.org/appfileformat.html) (2014). Bun's native `bun:sqlite` driver makes this particularly low-friction, since there's no FFI boundary or native addon compilation step.

**Stored procedures in relational databases** (PostgreSQL's PL/pgSQL, SQL Server's T-SQL, Oracle's PL/SQL) are the original "logic-as-data" pattern. The function body is stored in a system catalog table and executed by the database engine. bunrun's `server_actions` table is a JavaScript-flavored version of `pg_proc`.

**Supabase Edge Functions** and **Vercel Serverless Functions** represent the production-grade end of the spectrum this experiment occupies the opposite end of. They solve deployment, isolation, scaling, and routing. bunrun solves none of those, but demonstrates that the core mechanism -- fetch code from storage, execute it, return a response -- is surprisingly simple when the storage and the runtime are in the same process.
