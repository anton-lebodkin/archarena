/**
 * Limits that keep a public deploy inside the Workers AI free allowance
 * (10,000 neurons a day, reset at 00:00 UTC). A typical meeting uses about
 * 1,150 neurons, so three a day leave room for the owner's own testing.
 *
 * Each value can be overridden with the var of the same name in wrangler.jsonc.
 */
export interface Limits {
  /** Meetings that can start per UTC day, across everyone using the deploy. */
  meetingsPerDay: number;
  /** The app stops calling models once it has used this many neurons today. */
  dailyNeuronCap: number;
  /** One meeting wraps up once it has used this many neurons. */
  meetingNeuronCap: number;
  /** One meeting wraps up after this many rounds (a message or "let them continue" starts a round). */
  maxRounds: number;
}

export const DEFAULT_LIMITS: Limits = {
  meetingsPerDay: 3,
  dailyNeuronCap: 8_000,
  meetingNeuronCap: 2_000,
  maxRounds: 10,
};

export interface LimitsEnv {
  DAILY_MEETING_LIMIT?: string;
  DAILY_NEURON_CAP?: string;
  MEETING_NEURON_CAP?: string;
  MEETING_MAX_ROUNDS?: string;
}

/** A var that isn't a positive number falls back to the default. */
const positiveOr = (fallback: number, raw: string | undefined): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const limitsFrom = (env: LimitsEnv): Limits => ({
  meetingsPerDay: positiveOr(DEFAULT_LIMITS.meetingsPerDay, env.DAILY_MEETING_LIMIT),
  dailyNeuronCap: positiveOr(DEFAULT_LIMITS.dailyNeuronCap, env.DAILY_NEURON_CAP),
  meetingNeuronCap: positiveOr(DEFAULT_LIMITS.meetingNeuronCap, env.MEETING_NEURON_CAP),
  maxRounds: positiveOr(DEFAULT_LIMITS.maxRounds, env.MEETING_MAX_ROUNDS),
});

export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** "4 h 12 min", "35 min", "under a minute". */
export function formatWait(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "under a minute";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
