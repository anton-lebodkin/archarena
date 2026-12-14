# ArchArena

A practice architecture review. Three AI engineers argue over a system design, each blind to some of its flaws, and you cut in to find the three blind spots hidden in the scenario.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/cut-in-dark.gif">
  <img src="docs/media/cut-in-light.gif" alt="A meeting on a real-time view counter. The trainee cuts in while an engineer is still thinking, points out that retries count views twice, and the board credits the blind spot: 1 of 3 found." width="840">
</picture>

*Cutting in mid-turn: the turn being drafted is thrown away, a hidden judge credits the blind spot, and the engineers answer your point.*

The Pragmatist wants to ship it now, the Over-Engineer wants planet scale, and the Paranoid SRE wants to know what pages them at 3 a.m. You interrupt, push back and propose trade-offs, by typing or by voice. Every blind spot you find gets a short write-up, a hint costs you points, and a debrief scores you and reveals everything at the end. It runs on Cloudflare's Free plan: a Durable Object per meeting, Workers AI behind AI Gateway, and a React client.

## Three things worth a look

1. **The answers never reach the browser.** The blind spots live in the meeting's private SQLite, not in the state the Agents SDK syncs to every client. Before anyone sees a line, a spoiler guard checks it: a keyword match, then a small model that asks whether the line states both what triggers a flaw and what goes wrong. If the guard can't decide, the line counts as a leak. A test records every WebSocket frame and fails if a hidden blind spot shows up before the debrief.
2. **You can cut in at any moment.** Interrupting bumps an epoch and aborts the model call in flight, and nothing from an old epoch gets published. Comparing the AI Gateway log with the app's own usage log showed that Workers AI still bills an aborted call, so the budget charges such calls the most they could cost.
3. **Models write text; code makes the decisions.** The moderator is a transition table read by a pure `reduce`. The state diagram in the docs is generated from it, and a test fails if the two drift apart. The judge's verdicts count only if the quote they cite is in your own words.

## Quick start

You need Node.js 22.18 or later. Scripted fake models play the meeting, so you don't need a Cloudflare account and nothing costs anything. Wrangler still warns that AI bindings "may incur usage charges": in fake mode, no model is ever called.

```bash
npm ci
```

```bash
npm run dev:fake
```

The server keeps running (Ctrl+C stops it), so use a second terminal for the tests. Open http://localhost:5173, pick **Real-time video view counter** (the one scenario the fake models know) and start the meeting. When the moderator hands you the floor and the badge says *Your turn*, try: *"Retries will double count views: a phone that resends after a timeout gets counted twice."* The board should show 1 of 3 blind spots found. End the meeting to see the debrief.

```bash
npm test
```

## More

- [How it works](docs/architecture.md): diagrams of the system, one speaker turn and the moderator; the key decisions and the evidence behind them; the guarantees and the tests that enforce them; the cost of a real meeting.
- [Running it for real](docs/running.md): real models, deploying, the spending limits, tests and evals.
- [Evidence](docs/evidence/README.md): the logs and eval outputs the docs are built from.
- [Prompts](PROMPTS.md): the prompts given to Claude Code while building it, in order.
