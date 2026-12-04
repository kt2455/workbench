/**
 * The Workbench Worker: the "bouncer" between kyletebo.com and the model.
 *
 * It answers five addresses, listed in ROUTES below: GET /hello, a fixed
 * reply that proves the Worker is up; POST /check, the Tells Checker
 * (src/check.ts); POST /feedback, a visitor's "Not a tell" on a finding
 * (src/feedback.ts); GET /stats, the public totals (src/stats.ts); and
 * POST /mcp, the MCP server for AI assistants (src/mcp.ts). Every request
 * first passes the guest list (src/cors.ts).
 */

import { checkEndpoint } from "./check";
import { checkOrigin, preflightHeaders, type OriginCheck } from "./cors";
import { feedbackEndpoint } from "./feedback";
import { BASE_HEADERS, json, withErrorHandling } from "./http";
import { logRefused } from "./log";
import { mcpEndpoint } from "./mcp";
import { statsEndpoint } from "./stats";

type Endpoint = (
  request: Request,
  env: Env,
  origin: OriginCheck,
  ctx?: ExecutionContext,
) => Response | Promise<Response>;

/**
 * Every address the Worker answers, and the methods each one accepts.
 * Anything not listed here does not exist.
 */
const ROUTES: Record<string, Record<string, Endpoint>> = {
  "/hello": {
    GET: (_request, _env, origin) =>
      json(
        {
          ok: true,
          message: "Hello from the Workbench. The plumbing works.",
          phase: 0,
        },
        200,
        origin,
      ),
  },
  "/check": { POST: checkEndpoint },
  "/feedback": { POST: feedbackEndpoint },
  "/stats": { GET: statsEndpoint },
  "/mcp": { POST: mcpEndpoint },
};

async function handle(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const origin = checkOrigin(request, env.ALLOWED_ORIGIN);

  // An address that does not exist gets "not found" before anything else, and
  // writes nothing to the log. Cloudflare attaches the requested address to
  // every log line, so this keeps made-up addresses out of the log.
  const url = new URL(request.url);
  const route = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : undefined;
  if (route === undefined) {
    return json({ error: "not_found" }, 404, origin.kind === "refused" ? { kind: "none" } : origin);
  }

  // The guest list comes next, before any endpoint runs.
  if (origin.kind === "refused") {
    logRefused("origin", 403);
    return json({ error: "origin_not_allowed" }, 403, origin);
  }

  const methods = Object.keys(route);

  // A browser's preflight question, answered only for addresses that exist.
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...BASE_HEADERS, ...preflightHeaders(origin, methods) },
    });
  }

  // HEAD means "send me the headers of a GET, without the body". Uptime
  // checkers use it.
  const method = request.method === "HEAD" ? "GET" : request.method;
  const endpoint = Object.hasOwn(route, method) ? route[method] : undefined;
  if (endpoint === undefined) {
    return json({ error: "method_not_allowed" }, 405, origin);
  }

  const response = await endpoint(request, env, origin, ctx);
  if (request.method === "HEAD") {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}

export default {
  fetch: withErrorHandling(handle),
} satisfies ExportedHandler<Env>;

// The daily budget counter and the stats counter. Cloudflare needs them
// exported from this file.
export { BudgetKeeper } from "./budget";
export { StatsKeeper } from "./stats";
