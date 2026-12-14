import type { UsageReport } from "./models";
import { INITIAL_MODERATOR, type ModeratorState } from "./moderator";
import type { TranscriptLine } from "./prompts";
import type { MessageKind, PublicMessage, PublicNote, ScenarioBlueprint, Speaker, SpeakerRole } from "./schemas";
import { rows } from "./sql";

/**
 * Schema changes, applied in order and recorded in `meta.schema_version`.
 * Never edit a step that has shipped: add a new one.
 */
const MIGRATIONS: ReadonlyArray<readonly string[]> = [
  // 1: the original tables.
  [
    `CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      speaker TEXT NOT NULL,
      content TEXT NOT NULL,
      attack TEXT,
      ts INTEGER NOT NULL,
      epoch INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS turn_meta (
      message_id TEXT PRIMARY KEY,
      speaker TEXT NOT NULL,
      intentional_flaw TEXT,
      guard_attempts INTEGER NOT NULL,
      guard_result TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS judge_results (
      message_id TEXT PRIMARY KEY,
      verdict TEXT NOT NULL,
      accepted TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      neurons REAL NOT NULL,
      ts INTEGER NOT NULL
    )`,
  ],
  // 2: messages.epoch was written but never read.
  ["ALTER TABLE messages DROP COLUMN epoch"],
  // 3: hints and blind spot write-ups share the transcript; speakers say whose point they answer.
  [
    "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'say'",
    "ALTER TABLE messages ADD COLUMN reply_to TEXT",
    "ALTER TABLE messages ADD COLUMN data TEXT",
  ],
  // 4: speaker drafts the guard rejected, so a moderator fallback can be traced.
  [
    `CREATE TABLE IF NOT EXISTS rejected_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      speaker TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      text TEXT NOT NULL,
      verdict TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`,
  ],
];

type MessageRow = {
  seq: number;
  id: string;
  speaker: string;
  content: string;
  attack: string | null;
  ts: number;
  kind: string;
  reply_to: string | null;
  data: string | null;
};

/** A hint's data names the blind spot it points at: that stays private. A note's data is the published write-up. */
const toMessage = (r: MessageRow): PublicMessage => ({
  id: r.id,
  seq: r.seq,
  speaker: r.speaker as Speaker,
  content: r.content,
  attack: r.attack,
  ts: r.ts,
  kind: r.kind as MessageKind,
  replyTo: r.reply_to as Speaker | null,
  note: r.kind === "note" && r.data ? (JSON.parse(r.data) as PublicNote) : null,
});

/** Debate lines only: hints and write-ups aren't part of what speakers, the judge and the debrief read. */
const SAID = "kind = 'say'";

/** User messages with no judge result yet. */
const UNJUDGED = `FROM messages m LEFT JOIN judge_results j ON j.message_id = m.id WHERE m.speaker = 'user' AND j.message_id IS NULL`;

export interface NewMessage {
  speaker: Speaker;
  content: string;
  kind: MessageKind;
  replyTo: Speaker | null;
  note: PublicNote | null;
  /** Private: a hint's blind spot id. */
  data: string | null;
}

/** A meeting's private tables. Every query the agent runs lives here. */
export function createStore(storage: DurableObjectStorage) {
  const all = rows(storage.sql);
  const count = (query: string, ...params: SqlStorageValue[]) => all<{ n: number }>(query, ...params)[0]?.n ?? 0;

  const getMeta = <T>(key: string): T | null => {
    const row = all<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)[0];
    return row ? (JSON.parse(row.value) as T) : null;
  };
  const setMeta = (key: string, value: unknown): void =>
    void all("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));

  return {
    migrate(): void {
      all("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const from = getMeta<number>("schema_version") ?? 0;
      // Each step and its version bump commit together: a step that fails halfway leaves nothing to trip over next time.
      MIGRATIONS.slice(from).forEach((step, i) =>
        storage.transactionSync(() => {
          step.forEach((statement) => all(statement));
          setMeta("schema_version", from + i + 1);
        }),
      );
    },

    getMeta,
    setMeta,
    blueprint: () => getMeta<ScenarioBlueprint>("blueprint"),
    moderator: () => getMeta<ModeratorState>("moderator") ?? INITIAL_MODERATOR,
    /** Hints used per blind spot. */
    hintCounts: () => getMeta<Record<string, number>>("hints") ?? {},

    addMessage(m: NewMessage): PublicMessage {
      const id = crypto.randomUUID();
      const ts = Date.now();
      const data = m.note ? JSON.stringify(m.note) : m.data;
      const { seq } = all<{ seq: number }>(
        "INSERT INTO messages (id, speaker, content, attack, ts, kind, reply_to, data) VALUES (?, ?, ?, NULL, ?, ?, ?, ?) RETURNING seq",
        id,
        m.speaker,
        m.content,
        ts,
        m.kind,
        m.replyTo,
        data,
      )[0]!;
      return { id, seq, ts, speaker: m.speaker, content: m.content, attack: null, kind: m.kind, replyTo: m.replyTo, note: m.note };
    },

    history: (): PublicMessage[] =>
      all<MessageRow>("SELECT seq, id, speaker, content, attack, ts, kind, reply_to, data FROM messages ORDER BY seq").map(toMessage),

    /** The latest debate lines, oldest first, for prompts. */
    transcript: (limit: number): TranscriptLine[] =>
      all<{ speaker: string; content: string; attack: string | null }>(
        `SELECT speaker, content, attack FROM messages WHERE ${SAID} ORDER BY seq DESC LIMIT ?`,
        limit,
      )
        .reverse()
        .map((r) => ({ speaker: r.speaker as Speaker, content: r.content, attack: r.attack })),

    /** The latest debate lines, newest first. */
    recentLines: (limit: number) =>
      all<{ speaker: string; content: string }>(`SELECT speaker, content FROM messages WHERE ${SAID} ORDER BY seq DESC LIMIT ?`, limit).map(
        (r) => ({ speaker: r.speaker as Speaker, text: r.content }),
      ),

    /** A speaker's own latest lines, newest first. */
    ownLines: (speaker: SpeakerRole, limit: number): string[] =>
      all<{ content: string }>(`SELECT content FROM messages WHERE ${SAID} AND speaker = ? ORDER BY seq DESC LIMIT ?`, speaker, limit).map(
        (r) => r.content,
      ),

    hintsFor: (spotId: string): string[] =>
      all<{ content: string }>("SELECT content FROM messages WHERE kind = 'hint' AND data = ? ORDER BY seq", spotId).map((r) => r.content),

    messageText: (id: string): string | undefined => all<{ content: string }>("SELECT content FROM messages WHERE id = ?", id)[0]?.content,

    userText: (id: string): string | undefined =>
      all<{ content: string }>("SELECT content FROM messages WHERE id = ? AND speaker = 'user'", id)[0]?.content,

    // CASE, not AND: a hint's data isn't JSON, and SQLite doesn't promise to skip json_extract for it.
    hasNote: (spotId: string): boolean =>
      count("SELECT COUNT(*) AS n FROM messages WHERE CASE WHEN kind = 'note' THEN json_extract(data, '$.spotId') END = ?", spotId) > 0,

    addTurnMeta: (messageId: string, speaker: SpeakerRole, flaw: string, attempts: number, guard: string): void =>
      void all(
        "INSERT INTO turn_meta (message_id, speaker, intentional_flaw, guard_attempts, guard_result) VALUES (?, ?, ?, ?, ?)",
        messageId,
        speaker,
        flaw,
        attempts,
        guard,
      ),

    addDraft: (speaker: SpeakerRole, attempt: number, text: string, verdict: string): void =>
      void all("INSERT INTO rejected_drafts (speaker, attempt, text, verdict, ts) VALUES (?, ?, ?, ?, ?)", speaker, attempt, text, verdict, Date.now()),

    personaFlaws: () =>
      all<{ speaker: string; flaw: string | null }>("SELECT speaker, intentional_flaw AS flaw FROM turn_meta ORDER BY rowid"),

    isJudged: (messageId: string): boolean => count("SELECT COUNT(*) AS n FROM judge_results WHERE message_id = ?", messageId) > 0,

    markJudged: (messageId: string, verdict: string, accepted = "{}"): void =>
      void all(
        "INSERT OR REPLACE INTO judge_results (message_id, verdict, accepted, ts) VALUES (?, ?, ?, ?)",
        messageId,
        verdict,
        accepted,
        Date.now(),
      ),

    pendingJudgements: (): number => count(`SELECT COUNT(*) AS n ${UNJUDGED}`),

    unjudgedMessages: (): string[] => all<{ id: string }>(`SELECT m.id AS id ${UNJUDGED}`).map((r) => r.id),

    logUsage: (u: UsageReport): void =>
      void all(
        "INSERT INTO usage_log (role, model, input_tokens, output_tokens, neurons, ts) VALUES (?, ?, ?, ?, ?, ?)",
        u.role,
        u.model,
        u.inputTokens,
        u.outputTokens,
        u.neurons,
        Date.now(),
      ),
  };
}

export type Store = ReturnType<typeof createStore>;
