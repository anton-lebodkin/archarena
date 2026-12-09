import { DurableObject } from "cloudflare:workers";
import { nextUtcMidnight, utcDay, type Limits } from "./limits";
import type { QuotaStatus } from "./schemas";

export type Reservation = { ok: true; quota: QuotaStatus } | { ok: false; reason: "meetings" | "exhausted"; quota: QuotaStatus };

/** Days of counts to keep, for looking back at recent usage. */
const KEEP_DAYS = 7;

/**
 * The app-wide daily budget: one instance, named "global". A meeting reserves
 * a slot here before it calls any model, and reports every model call's
 * estimated neurons. Rate limiting at the Worker can't do this job: meeting
 * calls travel over an open WebSocket, so only the meeting itself sees them.
 */
export class DailyBudget extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS days (
      day TEXT PRIMARY KEY,
      meetings INTEGER NOT NULL DEFAULT 0,
      neurons REAL NOT NULL DEFAULT 0,
      exhausted INTEGER NOT NULL DEFAULT 0
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS reservations (meeting_id TEXT PRIMARY KEY, day TEXT NOT NULL)`);
  }

  status(limits: Limits): QuotaStatus {
    return this.read(limits, Date.now());
  }

  /** Takes one of today's meeting slots. Asking again for the same meeting doesn't take another. */
  reserveMeeting(meetingId: string, limits: Limits): Reservation {
    const now = Date.now();
    const day = utcDay(now);
    this.ensureDay(day);
    const quota = this.read(limits, now);
    const already = this.sql(`SELECT 1 FROM reservations WHERE meeting_id = ? AND day = ?`, meetingId, day).length > 0;
    if (already) return { ok: true, quota };
    if (quota.exhausted) return { ok: false, reason: "exhausted", quota };
    if (quota.meetingsLeft <= 0) return { ok: false, reason: "meetings", quota };

    this.sql(`UPDATE days SET meetings = meetings + 1 WHERE day = ?`, day);
    this.sql(`INSERT OR REPLACE INTO reservations (meeting_id, day) VALUES (?, ?)`, meetingId, day);
    this.prune(now);
    return { ok: true, quota: this.read(limits, now) };
  }

  /** Gives the slot back when a meeting failed before it began, e.g. the scenario couldn't be written. */
  releaseMeeting(meetingId: string): void {
    const day = utcDay(Date.now());
    const removed = this.sql(`DELETE FROM reservations WHERE meeting_id = ? AND day = ? RETURNING meeting_id`, meetingId, day);
    if (removed.length > 0) this.sql(`UPDATE days SET meetings = MAX(0, meetings - 1) WHERE day = ?`, day);
  }

  /** Adds one model call's estimated neurons. Returns whether the app should stop calling models today. */
  recordNeurons(neurons: number, limits: Limits): { exhausted: boolean } {
    const now = Date.now();
    const day = utcDay(now);
    this.ensureDay(day);
    if (neurons > 0) this.sql(`UPDATE days SET neurons = neurons + ? WHERE day = ?`, neurons, day);
    return { exhausted: this.read(limits, now).exhausted };
  }

  /** Workers AI reported the account's daily allowance as used up (error 3036). */
  markExhausted(): void {
    const day = utcDay(Date.now());
    this.ensureDay(day);
    this.sql(`UPDATE days SET exhausted = 1 WHERE day = ?`, day);
  }

  private read(limits: Limits, now: number): QuotaStatus {
    const row = this.sql<{ meetings: number; neurons: number; exhausted: number }>(
      `SELECT meetings, neurons, exhausted FROM days WHERE day = ?`,
      utcDay(now),
    )[0];
    const used = row?.meetings ?? 0;
    return {
      meetingsPerDay: limits.meetingsPerDay,
      meetingsUsed: used,
      meetingsLeft: Math.max(0, limits.meetingsPerDay - used),
      exhausted: (row?.exhausted ?? 0) === 1 || (row?.neurons ?? 0) >= limits.dailyNeuronCap,
      resetsAt: nextUtcMidnight(now),
    };
  }

  private ensureDay(day: string) {
    this.sql(`INSERT OR IGNORE INTO days (day) VALUES (?)`, day);
  }

  private prune(now: number) {
    const oldest = utcDay(now - KEEP_DAYS * 86_400_000);
    this.sql(`DELETE FROM days WHERE day < ?`, oldest);
    this.sql(`DELETE FROM reservations WHERE day < ?`, utcDay(now));
  }

  private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...bindings).toArray();
  }
}
