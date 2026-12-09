import { routeAgentRequest } from "agents";

export { MeetingRoomAgent } from "./agent";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // /agents/meeting-room-agent/<meeting id> goes to that meeting's agent; the
    // React app is served from static assets for everything else.
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
