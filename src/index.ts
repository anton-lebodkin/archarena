import { routeAgentRequest } from "agents";
import { limitsFrom } from "./limits";

export { MeetingRoomAgent } from "./agent";
export { DailyBudget } from "./budget";

/** Meeting ids are 16 lowercase hex characters, as the client generates them. */
export const MEETING_ID = /^[a-f0-9]{16}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/quota") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
      const quota = await env.DailyBudget.getByName("global").status(limitsFrom(env));
      const fakeModels = String(env.USE_FAKE_MODELS) === "true";
      return Response.json({ ...quota, fakeModels }, { headers: { "Cache-Control": "no-store" } });
    }

    // /agents/meeting-room-agent/<meeting id> goes to that meeting's agent; the
    // React app is served from static assets for everything else.
    const routed = await routeAgentRequest(request, env, { onBeforeConnect: checkMeetingRoute, onBeforeRequest: checkMeetingRoute });
    return routed ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Only meeting agents are reachable, only by well-formed ids, and only from
 * this site's own pages. The id check stops anyone creating agents under
 * arbitrary names; the origin check stops other sites' pages from using the
 * app (scripts can still send any header, which is why the daily budget, not
 * this, is what protects the free allowance).
 */
export function checkMeetingRoute(request: Request, route: { className: string; name: string }): Response | undefined {
  if (route.className !== "MeetingRoomAgent" || !MEETING_ID.test(route.name)) {
    return new Response("Not found", { status: 404 });
  }
  const origin = request.headers.get("Origin");
  if (origin !== null && !sameHost(origin, request.url)) {
    return new Response("Forbidden", { status: 403 });
  }
  return undefined;
}

function sameHost(origin: string, url: string): boolean {
  try {
    return new URL(origin).host === new URL(url).host;
  } catch {
    return false;
  }
}
