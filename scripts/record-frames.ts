/**
 * Records every WebSocket frame that a second browser tab on a meeting receives,
 * one JSON line per frame: {"t": ms since connecting, "frame": <parsed JSON>}.
 * Stops two seconds after the debrief arrives, or on Ctrl-C.
 *
 *   npx tsx scripts/record-frames.ts http://localhost:5174 <meeting id> frames.jsonl
 *
 * Connect it before you start the meeting, so it sees everything from the first frame.
 */
import { createWriteStream } from "node:fs";

const [base, meetingId, out] = process.argv.slice(2);
if (!base || !meetingId || !out) {
  console.error("usage: record-frames.ts <base url> <meeting id> <out.jsonl>");
  process.exit(2);
}

const file = createWriteStream(out);
const url = `${base.replace(/^http/, "ws")}/agents/meeting-room-agent/${meetingId}`;
const started = Date.now();
const socket = new WebSocket(url);
let frames = 0;

const parse = (data: string): unknown => {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
};

socket.addEventListener("open", () => console.log(`recording ${url}`));
socket.addEventListener("message", (event) => {
  const frame = parse(String(event.data));
  file.write(`${JSON.stringify({ t: Date.now() - started, frame })}\n`);
  frames++;
  const state = (frame as { type?: string; state?: { debrief?: unknown } }).state;
  if (state?.debrief) setTimeout(stop, 2000);
});
socket.addEventListener("close", () => stop());
socket.addEventListener("error", (event) => console.error("socket error", event));
process.on("SIGINT", () => stop());

let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  socket.close();
  file.end(() => {
    console.log(`${frames} frames in ${Math.round((Date.now() - started) / 1000)} s -> ${out}`);
    process.exit(0);
  });
}
