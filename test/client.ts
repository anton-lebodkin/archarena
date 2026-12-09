import { SELF } from "cloudflare:test";
import type { PublicMeetingState, PublicMessage } from "../src/schemas";

/** Where tests pretend the app is served from. */
export const ORIGIN = "http://archarena.test";

/**
 * A minimal browser stand-in: connects to a meeting over the same WebSocket
 * the React app uses, records every frame it receives, and makes RPC calls.
 */
export class TestClient {
  readonly frames: string[] = [];
  state: PublicMeetingState | null = null;
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  static async connect(meetingId: string, opts: { origin?: string } = {}): Promise<TestClient> {
    const client = new TestClient();
    const res = await SELF.fetch(`${ORIGIN}/agents/meeting-room-agent/${meetingId}`, {
      headers: { Upgrade: "websocket", ...(opts.origin ? { Origin: opts.origin } : {}) },
    });
    const ws = res.webSocket;
    if (!ws) throw new Error(`WebSocket upgrade failed: ${res.status}`);
    ws.accept();
    ws.addEventListener("message", (e) => client.onFrame(String(e.data)));
    client.ws = ws;
    await client.until((c) => c.state !== null, "initial state");
    return client;
  }

  private onFrame(raw: string) {
    this.frames.push(raw);
    const msg = JSON.parse(raw) as { type: string; state?: PublicMeetingState; id?: string; success?: boolean; result?: unknown; error?: string; done?: boolean };
    if (msg.type === "cf_agent_state" && msg.state) this.state = msg.state;
    if (msg.type === "rpc" && msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      if (msg.success === false) {
        this.pending.delete(msg.id);
        p.reject(new Error(msg.error ?? "rpc failed"));
      } else if (msg.done !== false) {
        this.pending.delete(msg.id);
        p.resolve(msg.result);
      }
    }
  }

  call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    });
  }

  sendRaw(value: unknown) {
    this.ws.send(JSON.stringify(value));
  }

  /** Messages published as turns, in order. */
  turns(): PublicMessage[] {
    return this.frames
      .map((f) => JSON.parse(f) as { type: string; message?: PublicMessage })
      .filter((m) => m.type === "archarena:turn" && m.message)
      .map((m) => m.message!);
  }

  async until(pred: (c: TestClient) => boolean, what: string, timeoutMs = 8000): Promise<void> {
    const start = Date.now();
    while (!pred(this)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ${what}. Last state: ${JSON.stringify(this.state)}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Waits for the debrief to be written. */
  debrief(): Promise<void> {
    return this.until((c) => c.state?.debrief !== null && c.state?.debriefPending === false, "the debrief");
  }

  close() {
    this.ws.close();
  }
}
