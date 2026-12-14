import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetFakes } from "../src/fakes";
import { ORIGIN, TestClient } from "./client";
import { getQuota, newMeetingId, resetBudget } from "./helpers";

beforeEach(async () => {
  resetFakes();
  await resetBudget();
});

const upgrade = (path: string, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, { headers: { Upgrade: "websocket", ...headers } });

describe("routing", () => {
  it("only reaches meeting agents, by well-formed ids", async () => {
    for (const path of [
      "/agents/meeting-room-agent/not-a-meeting",
      "/agents/meeting-room-agent/0123456789ABCDEF", // upper case
      "/agents/meeting-room-agent/0123456789abcdef0", // 17 characters
      "/agents/daily-budget/global", // a Durable Object, but not a meeting
    ]) {
      const res = await upgrade(path);
      expect(res.status, path).toBe(404);
      expect(res.webSocket, path).toBeNull();
    }
  });

  it("refuses other sites' pages", async () => {
    const id = newMeetingId();
    expect((await upgrade(`/agents/meeting-room-agent/${id}`, { Origin: "https://evil.example" })).status).toBe(403);
    // Sandboxed frames and file:// pages send "null".
    expect((await upgrade(`/agents/meeting-room-agent/${id}`, { Origin: "null" })).status).toBe(403);
    // Plain HTTP to the agent is checked too, not just WebSockets.
    const http = await SELF.fetch(`${ORIGIN}/agents/meeting-room-agent/${id}`, { headers: { Origin: "https://evil.example" } });
    expect(http.status).toBe(403);
  });

  it("accepts this site's own pages", async () => {
    const client = await TestClient.connect(newMeetingId(), { origin: ORIGIN });
    expect(client.state?.phase).toBe("setup");
    client.close();
  });
});

describe("GET /api/quota", () => {
  it("returns today's allowance, uncached", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/quota`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const quota = await getQuota();
    expect(quota).toMatchObject({ meetingsPerDay: 3, meetingsUsed: 0, meetingsLeft: 3, exhausted: false, fakeModels: true });
    expect(quota.resetsAt).toBeGreaterThan(Date.now());
    expect(quota.resetsAt - Date.now()).toBeLessThanOrEqual(86_400_000);
  });

  it("allows only GET", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/quota`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });
});
