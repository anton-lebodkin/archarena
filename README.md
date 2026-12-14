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

## By the numbers

Measured on real models on Dec 12, 2026: one full meeting (4 rounds, 4 messages from the trainee) and the evals run that day. Each figure links to the log it comes from.

| | Measured | Source |
|---|---|---|
| **Cost of a meeting** | 1,992 neurons over 46 model calls, about $0.022 at Paid-plan prices | [gateway log](docs/evidence/gateway-log.csv) |
| **Where it goes** | Speaker turns 68%, judge 11%, scenario 9%, spoiler guard 2% | [cost model](docs/architecture.md#cost-model) |
| **Spending limits** | The Free plan gives 10,000 neurons a day. The app caps a meeting at 2,000, the day at 8,000 and the public demo at 3 meetings | [limits](docs/running.md#limits) |
| **Cancelled calls still billed** | 2 of 46 calls (132.6 neurons): one cut off by Interrupt, one the app timed out | [gateway log](docs/evidence/gateway-log.csv), [decision 4](docs/architecture.md#key-decisions) |
| **Speaker turn** | 6.0 s median, 14.2 s slowest | [gateway log](docs/evidence/gateway-log.csv) |
| **Spoiler check** | 0.3 s median per draft | [gateway log](docs/evidence/gateway-log.csv) |
| **Judge** | 2.5 s median, 2.7 s slowest | [gateway log](docs/evidence/gateway-log.csv) |
| **Preparing a scenario** | 26 s, in one call | [gateway log](docs/evidence/gateway-log.csv) |
| **CPU** | 42 ms for the busiest Durable Object call on the first deploy, against a 30 s limit | [deploy](docs/running.md#deploy) |
| **Spoiler guard** | Caught 4 of 4 paraphrased leaks and flagged 0 of 6 clean drafts; the previous guard flagged 6 of 6 | [guard eval](docs/evidence/guard-eval.txt) |
| **Judge accuracy** | Credited 14 of 14 real finds, with 2 false credits on 11 near-misses | [judge eval](docs/evidence/judge-eval.txt) |
| **Scenario quality** | 12 of 15 blind spots graded strong, up from 2 of 15 with the old prompt. The grader agrees with 8 of 9 hand labels | [after](docs/evidence/blueprint-eval-after.txt), [before](docs/evidence/blueprint-eval-before.txt) |
| **Leaks in the real meeting** | None. Of the 3 blind spots and 4 hidden flaws, only the blind spot the trainee found reached the browser before the debrief, at the moment it was credited | [frame log](docs/evidence/frames.jsonl) |
| **Tests** | 108 tests in about 20 s. CI also runs the quick start on a fresh clone and checks every docs link and diagram | [tests](docs/running.md#tests) |

The meeting ran on the previous spoiler guard, which flagged 14 of 18 drafts and drove the cost up. The current guard has passed the eval but hasn't run a full meeting yet.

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
