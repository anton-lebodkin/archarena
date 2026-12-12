# ArchArena

A simulated architecture review meeting. Three AI engineers argue about a system design:

- **The Pragmatist:** ship it now.
- **The Over-Engineer:** build it for planet scale.
- **The Paranoid SRE:** what pages me at 3 a.m.?

Each one is blind to some flaws. Three critical blind spots are hidden in the scenario. You interrupt, push back and propose trade-offs, by typing or by voice. The engineers answer your points, not just each other. A hidden judge credits the blind spots you uncover and puts your decisions on a live Decision Board. Every blind spot you find gets a short write-up in the style of a systems book. If you're stuck, ask the moderator for a hint, at a cost to your score. At the end, a debrief scores you and reveals everything.

It runs on Cloudflare: a Durable Object (Agents SDK) per meeting, Workers AI behind AI Gateway, and a React client served as Workers Static Assets. It is built to stay on the **Free plan**.

## Run it

```bash
npm install
```

**UI only, no account needed.** Runs everything locally on scripted fake models:

```bash
npm run dev:fake
```

**With real models.** The Workers AI binding always runs remotely, even in local dev, so this needs two one-time steps:

1. Sign in: `npx wrangler login`.
2. Register your free `workers.dev` subdomain: Cloudflare dashboard → Workers & Pages. Local dev reaches Workers AI through a proxy Worker on your account, and it needs that subdomain.

Then:

```bash
npm run dev
```

Calls go through the AI Gateway named in `AI_GATEWAY_ID` (default `default`). If calls fail with a gateway error, create a gateway with that name under AI → AI Gateway, or point the var at one you already have.

**Deploy.**

```bash
npm run deploy
```

It deploys to `https://archarena.<your-subdomain>.workers.dev`. A public deploy is safe to leave open: the daily limits below stop anyone from spending more than the free allowance. To keep it to yourself, put it behind Cloudflare Access (the Worker's Settings → Domains & Routes).

On the first deploy (Dec 9, 2026), a short meeting on the live site worked end to end: preparing, the opening exchange, one message, the judge recording a decision, and the debrief. It made 13 model calls (~551 neurons) and logged no errors. The busiest Durable Object call used 42 ms of CPU. That's well inside the limit: a Durable Object request gets 30 s of CPU, and time spent waiting on model calls doesn't count. (The Free plan's 10 ms CPU limit applies to the routing Worker, which only forwards requests.)

**Daily limits.** The Free plan gives the whole account 10,000 neurons a day. A public demo shares that between everyone, so a `DailyBudget` Durable Object (`src/budget.ts`) enforces four vars from `wrangler.jsonc`:

| Var | Default | What happens |
|---|---|---|
| `DAILY_MEETING_LIMIT` | 3 | Meetings that can start per UTC day, across all visitors. The next one is refused with the time until 00:00 UTC. |
| `DAILY_NEURON_CAP` | 8000 | Once the app has used this much today, running meetings wrap up and go to the debrief. The remaining 2,000 leave room for your own testing. |
| `MEETING_NEURON_CAP` | 2000 | One meeting wraps up once it has used this much. |
| `MEETING_MAX_ROUNDS` | 10 | One meeting wraps up after this many rounds. |

A meeting that fails to prepare gives its slot back. `GET /api/quota` returns today's count, and the setup screen shows it.

## Test it

```bash
npm test                # 33 tests on fake models, no network
npm run typecheck
npm run eval:live       # real models; ~2,500 neurons per run
npm run eval:judge      # judge precision on near-miss messages; ~300 neurons
```

The most important test, in `test/agent.test.ts`, records every WebSocket frame a browser receives during a meeting. It asserts that no blind-spot concept, leak term or persona flaw shows up before the debrief, including for a client that joins mid-meeting.

`eval/live.eval.ts` runs the real prompts against real models and prints:

- whether the blueprints pass the audit;
- for each speaker model: JSON failures, draft leaks caught by term matching and by the guard model, moderator fallbacks, latency and neurons;
- judge recall on explicit mentions (target 3/3) and false credits on decoys (target 0);
- whether aborting a call returns promptly.

It also prints every published turn next to the hidden blind spots, so you can read them and count any leaks the guardrail let through (target 0).

## How it works

```
browser ── WebSocket ──► MeetingRoomAgent (Durable Object, one per meeting)
                           ├─ public state (synced): phase, brief, board, score, usage
                           ├─ private SQLite: blueprint, messages, hidden turn metadata, judge log
                           ├─ moderator: pure state machine (src/moderator.ts)
                           └─ models (src/models.ts) ──► AI Gateway ──► Workers AI
```

- **The secret stays on the server.** Agent state is broadcast to every client, so the blueprint (blind spots, persona cards) and each turn's `intentionalFlaw` live in private SQLite tables. The browser only gets uncovered spots as `{id, concept}`, and the full reveal arrives at the debrief.
- **Speakers never see the blind spots.** Each persona gets a stance and focus areas. Listing the answers as "forbidden topics" would prime the model to mention them.
- **Spoiler guardrail.** It runs on every turn before anyone sees it:
  - First, free term matching against each blind spot's `leakTerms`.
  - Then a small model check (GLM-4.7-Flash). The check fails closed.
  - A leaking turn is regenerated up to 2 times; after that the moderator speaks instead.
- **Speakers answer you.** After you speak, every responder is handed your message as "the point you must answer", sees its own earlier lines so it moves on rather than repeating them (a draft that restates one gets one more try), and puts a reaction before its proposal. In prompts you are "Trainee": a transcript line labelled "You" reads to a model told "You are The Pragmatist" as its own.
- **A blind spot you raise stops being secret.** The guardrail only protects blind spots you haven't found. If a draft touches one while the judge is still reading your message, it waits for the judge (up to 25 s): once your point is credited, the speakers can discuss it with you instead of being steered away.
- **Hints.** The moderator gives up to two per blind spot: a nudge toward the area, then a pointed question. They are checked against the blind spot's terms and replaced by a generic hint if they give it away. Speakers and the judge never see them. A blind spot found after one hint is worth 60% of its points; after two, 40%.
- **Write-ups.** When the judge credits a blind spot, a queued task writes it up: what you spotted, the mechanism, a numbered failure in this system, two or three remedies with their costs, and where this team should start. Any sentence that touches a blind spot still hidden is cut before it's published.
- **Voice input** uses the browser's own speech recognition (Web Speech API): free and serverless, in Chrome, Edge and Safari. Firefox doesn't have it, so the mic button isn't shown there. Dictated words land in the message box for you to edit before sending.
- **Whole turns, typed out.** Workers AI JSON mode doesn't stream, and the guardrail has to read the whole turn first. So turns are generated whole and revealed with a typing animation.
- **Interrupt.** It bumps an epoch and aborts the in-flight call. Any result tagged with an older epoch is thrown away. Every model call also has a per-role timeout, so a hung call hands the floor back to you instead of leaving the meeting stuck.
- **Only real meetings are reachable.** The Worker routes only `/agents/meeting-room-agent/<16 hex characters>` and refuses WebSocket and HTTP requests from other sites' pages (`src/index.ts`). Callable inputs are checked with zod on the server.
- **Meetings expire.** Each meeting schedules its own deletion a week after it opens; its storage goes with it.
- **The judge runs in the background** (`this.queue()`), so it never blocks the meeting. Code checks every verdict: blind-spot ids must exist, and the evidence quote must appear in what you actually wrote. Hallucinated credit is rejected.
- **Models are chosen in one file.** `src/models.ts` maps each role to a model:
  - Llama 3.3 70B writes the scenario, the speaker turns and the debrief. The scenario and speakers use Workers AI JSON mode. The debrief asks for JSON in the prompt instead, because JSON mode returned empty lists.
  - gpt-oss-120b, with low reasoning, is the judge, writes hints and writes up found blind spots.
  - GLM-4.7-Flash is the guard.

  Moving a role to OpenAI, Google or Anthropic through AI Gateway means changing its id there, and that provider then bills per token.

## Cost

The Free plan includes 10,000 neurons a day and cannot bill you. Once the allowance is used up, calls fail until 00:00 UTC, and the app says so. The daily limits above stop well before that. The Decision Board shows an estimate of each meeting's neuron use against its cap.

Measured per call in the live eval (December 2026):

| Call | Model | Neurons |
|---|---|---|
| Scenario | Llama 3.3 | ~112 |
| Speaker turn | Llama 3.3 | ~38 |
| Guard check | GLM-4.7-Flash | ~2 |
| Judge | gpt-oss-120b | ~29 |
| Debrief | Llama 3.3 | ~97 |
| Hint | gpt-oss-120b | ~60 (estimate) |
| Blind spot write-up | gpt-oss-120b | ~75 (estimate) |

A meeting with about 16 speaker turns, a few regenerations and 6 messages from you comes to roughly **1,150 neurons**. The allowance covers about 8 such meetings a day; the public deploy allows 3, so a long meeting can't push the rest out.

## Model results

From `npm run eval:live`: 3 topics, 5 speaker turns each.

| Speaker model | JSON failures | Drafts flagged | Moderator fallbacks | Latency p50 / p90 | Neurons per turn |
|---|---|---|---|---|---|
| Llama 3.3 70B (JSON mode) | 0 of 16 | 1 of 16 | 0 of 15 turns | 4.2 s / 6.9 s | ~38 |
| Gemma 4 26B (reasoning off) | 0 of 26 | 15 of 26 | 4 of 15 turns | 2.4 s / 3.3 s | ~8 |

Llama 3.3 stays the speaker. Gemma 4 is five times cheaper and faster, and its arguments are sharper. But that sharpness keeps tripping the guard, which often flags all three blind spots at once on pointed text, and a quarter of its turns were replaced by the moderator.

Gemma 4 and GLM-4.7 reason by default. With a small token budget they can spend all of it reasoning and return an empty reply, so they need `reasoningEffort: null`.

Other findings:

- **Leaks:** reading all 15 published Llama turns against the hidden blind spots, none named a blind spot's mechanism. One SRE line asked for a recovery plan "to minimize downtime and data loss" in a meeting whose blind spot was a data-loss window: borderline.
- **Judge:** in JSON mode, Llama 3.3 returned empty lists and credited 0 of 9 blind-spot mentions. Asking for JSON in the prompt fixed that: 9 of 9 credited, 0 obvious decoys credited, and the decision found in 3 of 3 "I'd accept X because Y" messages.
- **Judge on near-misses:** a real meeting on real models showed a second problem. Messages that only used the right words got credit for a blind spot they never raised: "reject stale timestamps" counted as clock skew, "events arrive out of order" as partition skew. `eval/judge.eval.ts` has 5 paraphrased hits and 5 near-misses like these:

  | Judge | Hits credited | False credits | Slowest call |
  |---|---|---|---|
  | Llama 3.3, original prompt | 5/5 | 4 | — |
  | Llama 3.3, stricter prompt | 5/5 | 3 | — |
  | GLM-4.7-Flash, reasoning on | 5/5 | 2 | 39 s |
  | gpt-oss-120b, low reasoning | 5/5 | 1 | 3.7 s |

  gpt-oss-120b is now the judge, at the same ~29 neurons a call. Its one false credit is the most borderline case: stale timestamps counted as clock skew.
- **A full meeting** on real models, payment webhooks topic:
  - About 35 s to prepare; speaker turns arrived in about 4 s each.
  - Interrupt stopped a real in-flight call with no stale turn afterwards.
  - Debrief with scores, the reveal and each persona's hidden flaws.
  - 12 model calls, ~529 neurons.
- **Abort:** an aborted speaker call returned 7 ms after the abort.

## Layout

| Path | What |
|---|---|
| `wrangler.jsonc` | Durable Objects + SQLite migrations, AI binding, assets, limits, observability |
| `src/index.ts` | Routing: meeting ids and origins checked, `/api/quota` |
| `src/agent.ts` | `MeetingRoomAgent`: lifecycle, callable methods, the debate loop, queued tasks, budgets |
| `src/meeting.ts` | The meeting's rules as pure functions: who a speaker answers, hint targets, write-up scrubbing, crediting, the public debrief |
| `src/store.ts` | Every query on the meeting's private SQLite tables; migrations as data |
| `src/budget.ts` | `DailyBudget`: app-wide meetings and neurons per UTC day |
| `src/limits.ts` | The four limits and their defaults |
| `src/prompts.ts` | Scenario, persona, guard, judge, hint, write-up and debrief prompts |
| `src/schemas.ts` | Zod schemas, public state and event types, topic presets |
| `src/models.ts` | Model routing, per-role timeouts and retries, JSON-mode fallback, usage reporting, friendly errors |
| `src/moderator.ts` | Turn order, tension, pauses, phases: a transition table read by `reduce` |
| `src/guardrail.ts` | The spoiler check (leak-term matcher, then the guard model), guard reply parser, blueprint audit |
| `src/judge.ts` | Verdict validation, progress score |
| `src/fakes.ts` | Scripted models for tests and `dev:fake` |
| `src/async.ts`, `src/sql.ts`, `src/text.ts` | Small shared helpers: `settle`, `sleep`, `waitFor`, `retryUntil`; the SQL query helper; text matching and sentence limits |
| `src/client/` | React UI: setup, debate feed, write-up cards, composer with voice input (`dictation.ts`), Decision Board, debrief; pure helpers in `feed.ts`, browser helpers in `dom.ts` |
| `test/` | Unit and agent tests (Workers Vitest integration) |
| `eval/` | Live model evaluation |

## Not checked yet

- The reworked speaker prompt (reactions, no repeats), hints and write-ups on real models: so far only the scripted fakes have run them. The hint and write-up costs above are estimates.
- Voice input with a real microphone.
- Whether an aborted Workers AI call is still billed: compare the AI Gateway logs.
- The judge on more topics than the two in `eval/judge.eval.ts`.
- Blueprint quality varies between runs. Some blind spots are strong (clock skew in a rate limiter); others are thin (counter overflow in a view counter) or muddled ("remote allowance overcount" in a rate limiter).
