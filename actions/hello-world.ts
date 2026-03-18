/**
 * hello-world.ts — A sample server action.
 *
 * Every action must `export default` an async function that receives a
 * BridgeContext and returns a Response. That's the entire contract.
 *
 * Deploy:  bun run deployer.ts hello-world actions/hello-world.ts
 * Execute: curl http://localhost:3000/hello-world
 */

interface BridgeContext {
  req: Request;
  params: string[];
  db: import("bun:sqlite").Database;
}

export default async function (ctx: BridgeContext): Promise<Response> {
  const url = new URL(ctx.req.url);

  return Response.json({
    action: "hello-world",
    message: "Hello from a hot-swappable action!",
    method: ctx.req.method,
    path: url.pathname,
    params: ctx.params,
    timestamp: new Date().toISOString(),
    meta: {
      hint: "Edit this file, re-deploy, and hit this URL again — zero downtime.",
    },
  });
}
