import { env, runInDurableObject, SELF } from "cloudflare:test";
import { utcDay } from "../src/limits";
import type { QuotaStatus } from "../src/schemas";
import { ORIGIN, TestClient } from "./client";

export const TOPIC = "Real-time video view counter";

/** The same shape the client uses: 16 lowercase hex characters. */
export const newMeetingId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

/** Connects, starts a meeting and waits for the opening exchange. */
export async function openMeeting(meetingId = newMeetingId()) {
  const client = await TestClient.connect(meetingId);
  await client.call("startMeeting", TOPIC);
  await client.until((c) => c.state?.phase === "awaiting_user", "the opening exchange");
  return client;
}

export function meetingStub(meetingId: string) {
  return env.MeetingRoomAgent.get(env.MeetingRoomAgent.idFromName(meetingId));
}

const budgetStub = () => env.DailyBudget.getByName("global");

/** The app-wide budget is one Durable Object that outlives each test, so it's emptied before each. */
export async function resetBudget() {
  await runInDurableObject(budgetStub(), (_budget, state) => {
    state.storage.sql.exec("DELETE FROM days");
    state.storage.sql.exec("DELETE FROM reservations");
  });
}

/** Pretends the app has already used this many neurons today. */
export async function setNeuronsUsedToday(neurons: number) {
  await runInDurableObject(budgetStub(), (_budget, state) => {
    state.storage.sql.exec(
      "INSERT INTO days (day, neurons) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET neurons = excluded.neurons",
      utcDay(Date.now()),
      neurons,
    );
  });
}

export async function getQuota(): Promise<QuotaStatus> {
  const res = await SELF.fetch(`${ORIGIN}/api/quota`);
  return (await res.json()) as QuotaStatus;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
