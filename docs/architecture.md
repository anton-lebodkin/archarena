# How ArchArena works

ArchArena simulates an architecture review. Three model-played engineers debate a design, and each is blind to some of its flaws. The trainee cuts in, pushes back, and tries to find the three blind spots hidden in the scenario. A judge that nobody sees credits what they find, and a debrief scores them at the end.

This page is for engineers judging the design. Every number on it comes from a run that is saved in [docs/evidence](evidence/README.md): a real meeting on real models (its WebSocket frame log, usage log and AI Gateway log), and the evals.

- [What a meeting looks like](#what-a-meeting-looks-like)
- [The system at a glance](#the-system-at-a-glance)
- [One speaker turn](#one-speaker-turn)
- [The moderator](#the-moderator)
- [Key decisions](#key-decisions)
- [Guarantees](#guarantees)
- [Cost model](#cost-model)
- [Open issues](#open-issues)
- [Code map](#code-map)

## What a meeting looks like

The trainee picks a topic and gets a brief. The engineers open the debate and pause for the trainee. The Decision Board on the right shows the blind spots found, the decisions made and the score. At the end, the debrief scores the meeting and reveals everything that was hidden. These screenshots are recorded on the fake models by [scripts/record-media.ts](../scripts/record-media.ts), in light and dark.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/meeting-dark.png">
  <img src="media/meeting-light.png" alt="A meeting in progress: the debate feed on the left, the Decision Board on the right with 1 of 3 blind spots found." width="840">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/debrief-dark.png">
  <img src="media/debrief-light.png" alt="The debrief: scores for critical thinking, trade-off reasoning and communication, then every blind spot and each engineer's hidden flaws." width="840">
</picture>

The start screen: [light](media/setup-light.png), [dark](media/setup-dark.png).

## The system at a glance

```mermaid
flowchart LR
  trainee(["Trainee's browser<br/>React client"])
  speech["Browser speech service<br/>(Web Speech API)"]
  subgraph cf["Cloudflare, Free plan"]
    worker["Worker<br/>src/index.ts"]
    assets["Static assets<br/>the React build"]
    agent["MeetingRoomAgent<br/>one Durable Object per meeting<br/>src/agent.ts"]
    sqlite[("Private SQLite<br/>blueprint, messages, hidden turn data,<br/>judge log, usage log, rejected drafts")]
    budget["DailyBudget<br/>one Durable Object for the app<br/>src/budget.ts"]
    gateway["AI Gateway<br/>logs, cost per request"]
    ai["Workers AI<br/>Llama 3.3 70B, gpt-oss-120b, gpt-oss-20b"]
  end
  trainee -- "page, GET /api/quota" --> worker
  worker --> assets
  worker -- "today's quota" --> budget
  trainee <-- "WebSocket: public state, finished turns, calls" --> agent
  agent --- sqlite
  agent -- "neurons spent" --> budget
  agent -- "every model call" --> gateway
  gateway --> ai
  trainee -. "dictation audio" .-> speech
```

| Part | What it holds or does | Code |
|---|---|---|
| Worker | Serves the client; routes `/agents/meeting-room-agent/<16 hex>` to that meeting's agent and refuses other names and other sites' pages; serves `GET /api/quota`. | [src/index.ts](../src/index.ts) |
| MeetingRoomAgent | One per meeting. Public state, synced to every browser: phase, brief, board, score, usage. Private SQLite that never leaves the server: the blueprint with the blind spots, each turn's hidden flaw, the judge's log. Runs the debate loop, queued judge and write-up tasks, and the budgets. | [src/agent.ts](../src/agent.ts), [src/store.ts](../src/store.ts) |
| Rules | Pure functions with no model in them: the moderator, who answers whom, judge validation, scoring, hint limits, budget checks. | [src/moderator.ts](../src/moderator.ts), [src/meeting.ts](../src/meeting.ts), [src/judge.ts](../src/judge.ts), [src/limits.ts](../src/limits.ts) |
| Spoiler guard | Checks every line before anyone sees it: a free leak-term match, then a model. Fails closed. | [src/guardrail.ts](../src/guardrail.ts) |
| DailyBudget | One for the whole app: meetings started and neurons spent per UTC day, so a public demo can't spend more than the free allowance. | [src/budget.ts](../src/budget.ts) |
| Models | One table maps each role to a model, its token limit, timeout and retries. Every call goes through AI Gateway. | [src/models.ts](../src/models.ts) |

Which model plays which role, and why, is under [Key decisions](#key-decisions).

## One speaker turn

The agent asks the moderator who speaks next, drafts a turn, checks it for spoilers, and publishes it only if nothing has moved on in the meantime.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as MeetingRoomAgent
  participant S as Speaker model (Llama 3.3)
  participant G as Spoiler guard
  participant J as Judge task
  A->>A: takeTurn(epoch): the moderator names the speaker
  A->>B: state: speakingNow = the speaker
  A->>S: brief, persona card, transcript, the point to answer, own earlier lines (never the blind spots)
  S-->>A: reaction, proposal, intentionalFlaw (JSON mode)
  A->>G: spoken text, the blind spots not found yet, what the trainee said
  G->>G: leak terms first (free), then gpt-oss-20b
  opt flagged while the judge is still reading the trainee's message
    A->>J: wait up to 25 s for the verdict
    J-->>A: credited blind spots stop being secret
    A->>G: check again against the blind spots still hidden
  end
  alt still a leak, fewer than 3 drafts so far
    A->>A: keep the draft privately in rejected_drafts
    A->>S: draft again
  else clean
    A->>A: is the epoch still the one this turn started in?
    alt no: Interrupt, a new message or End came in
      A->>A: drop the turn without a trace
    else yes
      A->>A: save the message, keep intentionalFlaw private
      A->>B: archarena:turn with the speaker and the text
      B->>B: types it out
      A->>A: reduce(speaker_done)
    end
  end
```

After a third leaking draft the moderator speaks instead ("The Pragmatist is reconsidering their point"), so the meeting can't loop.

Cutting in works through the same epoch. Interrupt, a new message and End each go through `reduce`, which bumps the epoch, and then abort the model call in flight. The debate loop checks the epoch before every write, so anything started before the cut is thrown away, even a reply that arrives later:

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as MeetingRoomAgent
  participant M as Model call in flight
  B->>A: sendUserMessage (or interrupt, or endMeeting)
  A->>A: reduce: new round, epoch + 1
  A->>M: abort
  Note over M: Workers AI still finishes and bills it, so the budget charges the most it could cost
  A->>A: the old turn sees a new epoch and returns without writing
  A->>A: queue the judge, start the new round
```

## The moderator

The moderator is a transition table read by `reduce` in [src/moderator.ts](../src/moderator.ts): turn order, when the meeting pauses for the trainee, and when it ends. No model is involved. The diagram below is generated from `reduce` by trying every event on a sample state for each phase. [test/docs.test.ts](../test/docs.test.ts) fails if the code and this diagram drift apart.

<!-- moderator-diagram:start (generated from reduce by `npm run docs:diagram`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> setup
  setup --> debating: start / epoch + 1
  debating --> debating: speaker_done (more speakers queued)
  debating --> debating: user_message / epoch + 1
  debating --> awaiting_user: interrupt / epoch + 1
  debating --> debrief: end / epoch + 1
  debating --> awaiting_user: speaker_done (last speaker in the round)
  awaiting_user --> debating: user_message, user_pass / epoch + 1
  awaiting_user --> debrief: end / epoch + 1
  debrief --> [*]
```
<!-- moderator-diagram:end -->

The epoch is the one rule that keeps cutting in safe. Every transition that makes in-flight work stale (a start, a new round, an interrupt, the end) bumps it, and nothing is published under an old epoch. A speaker finishing doesn't bump it, because the next speaker's turn builds on that one.

## Key decisions

Each decision comes with the evidence that drove it.

**1. The answers stay on the server.** The Agents SDK broadcasts agent state to every client, so anything in state can be read in the browser's dev tools. The blueprint (blind spots, leak terms, persona cards) and each turn's `intentionalFlaw` live in private SQLite. Browsers get finished turns and public state only. A blind spot reaches them as `{id, concept}` once it's found, and everything else is revealed at the debrief.
*Evidence:* the [frame log](evidence/frames.jsonl) of a real meeting holds every frame a second browser received over 322 s: 127 frames, of which 104 were state syncs and 18 were finished turns. Before the debrief, bs1's name appears first in the frame that credits it, and its leak term only later, in its write-up. bs2 and bs3 never appear, and none of the 4 hidden persona flaws does. All of them appear in the debrief frame. A test enforces the same thing on every run (see [Guarantees](#guarantees)).

**2. Models write text; code makes every decision.** Turn order, pauses, scoring, budgets and the meeting's end are pure functions. The judge's verdict is only a proposal: code drops blind-spot ids that don't exist and quotes the trainee never wrote.
*Evidence:* the moderator diagram above is derived from the code, and the judge's checks are unit-tested. In the [judge eval](evidence/judge-eval.txt), every credit came with a quote that appears in the message.

**3. Turns are generated whole, then typed out.** Workers AI's JSON mode doesn't stream, and the guard has to read the whole turn before anyone sees it. So the client types each finished turn out instead of streaming tokens.
*Evidence:* in the [gateway log](evidence/gateway-log.csv), speaker calls took 6.0 s at the median and 14.2 s at the most; the guard added 0.3 s at the median. That's slow enough to need the "thinking" bubble and the typing reveal.

**4. Abandoned calls are charged at the most they could cost.** Interrupting aborts the call in flight, but aborting doesn't stop Workers AI. In the real meeting the gateway logged 46 calls and 1,992.0 neurons, while the app recorded 44 calls and 1,859.4. The two missing calls were the speaker call that Interrupt cut off (60.2 neurons) and a call the app gave up on after its 30 s timeout (72.3 neurons). Both ran to completion and were billed. For the other 44 calls, the app's neuron count matched the gateway's to two decimals. Since the usage of an abandoned call never arrives, the app now charges it the most it could cost: about 3 characters per input token, plus every output token allowed.
*Evidence:* [gateway-log.csv](evidence/gateway-log.csv) (column `in_app_usage_log`) and [usage-log.csv](evidence/usage-log.csv).

**5. The guard runs on gpt-oss-20b and asks two questions.** A line gives a blind spot away only if it states both the situation that triggers it and what goes wrong. In the real meeting, GLM-4.7-Flash with the old prompt ("mentions, describes or clearly hints at") flagged 14 of the 18 drafts it checked, most of them answers to the trainee, and 3 turns were replaced by the moderator after three flagged drafts each. Telling it what the trainee had already said didn't help. On ten drafts, six of them real answers from that meeting and four written to leak a blind spot in other words:

| Guard | Leaks caught | Clean drafts flagged | Neurons per check |
|---|---|---|---|
| GLM-4.7-Flash, old prompt plus the trainee's words | 4 of 4 | 6 of 6 | ~3 |
| GLM-4.7-Flash, two-question prompt | 4 of 4 | 6 of 6 | ~3 |
| gpt-oss-20b, a stricter one-paragraph prompt | 4 of 4 | 3 of 6 | ~15 |
| gpt-oss-20b, two-question prompt | 4 of 4 | 0 of 6 | ~15 |

The new guard costs five times as much per check. At 18 checks a meeting that's about 270 neurons instead of 47, but each leaking draft it no longer rejects saves a ~68-neuron regeneration.
*Evidence:* [guard-eval.txt](evidence/guard-eval.txt), produced by [eval/guard.eval.ts](../eval/guard.eval.ts).

**6. gpt-oss-120b is the judge.** In a real meeting, Llama 3.3 credited messages that only used the right words: "reject stale timestamps" counted as clock skew. Comparing judges on near-misses like that, Llama 3.3 made 3 or 4 false credits on 5 near-misses, and gpt-oss-120b made 1, at about the same cost. On the wider eval it credited all 14 paraphrased hits and made 2 false credits on 11 near-misses, with its slowest call at 4.3 s.
*Evidence:* [judge-eval.txt](evidence/judge-eval.txt), produced by [eval/judge.eval.ts](../eval/judge.eval.ts).

**7. Llama 3.3 70B is the speaker.** In the live eval, Gemma 4 26B was five times cheaper and faster, but 15 of its 26 drafts were flagged and 4 of 15 turns fell back to the moderator, against 1 of 16 and none for Llama 3.3. That eval used the old guard, so part of Gemma's result was the guard over-blocking. It's worth running again (see [Open issues](#open-issues)).

**8. Scenarios are built from concrete failure stories.** The old prompt asked for "blind spots" and got abstractions: "Idempotency", "View Count Overflow". The new one picks failures from a catalog (duplicate processing on retries, lost updates, hot keys, retry storms, clock skew, split brain and others), writes each as a trigger in this system plus what goes wrong and who notices, and puts the facts needed to spot them into the brief without naming them. A grader calibrated against 9 hand-labelled blind spots (it agreed on 8) rated 2 of 15 strong before and 12 of 15 after. Reading them myself, I'd say about 4 before and 9 or 10 after.
*Evidence:* [blueprint-eval-before.txt](evidence/blueprint-eval-before.txt), [blueprint-eval-after.txt](evidence/blueprint-eval-after.txt), produced by [eval/blueprint.eval.ts](../eval/blueprint.eval.ts). Two of the five new blueprints failed the audit because a persona's focus area named a blind spot. That focus area is now dropped instead of the blueprint being thrown away.

**9. Spending limits live in a Durable Object.** The Free plan gives the whole account 10,000 neurons a day, and a public demo shares them. `DailyBudget` counts meetings and neurons per UTC day across everyone. A meeting stops at its own cap, and running meetings wrap up when the app's daily cap is reached. Limits are in [running.md](running.md#limits).

**10. Voice input uses the browser's own speech recognition.** The Web Speech API costs nothing and needs no server. Chrome, Edge and Safari have it, and Firefox doesn't, so the mic button is hidden there. Chrome sends the audio to its own speech service.

## Guarantees

Each guarantee is enforced by the test it links to. The tests run on scripted fake models with no network, on every push (`npm test`).

| The system guarantees that… | Enforced by |
|---|---|
| No hidden blind spot, leak term or persona flaw reaches a browser before the debrief, including a browser that joins mid-meeting. | [never sends a blind spot, a leak term or an intentional flaw to the browser before the debrief](../test/agent.test.ts) |
| A draft that leaks is never published: it's drafted again, up to 2 more times, and then the moderator speaks instead. | [regenerates a turn that leaks, and never publishes the leaking draft](../test/agent.test.ts), [falls back to the moderator when every draft leaks](../test/agent.test.ts) |
| The spoiler check fails closed: a guard reply it can't read counts as a leak. | [the spoiler check fails closed when the guard's reply can't be read](../test/robustness.test.ts), [returns null when there is no verdict, so the check fails closed](../test/core.test.ts) |
| Nothing started before an Interrupt, a new message or End is published. | [Interrupt discards the turn being generated](../test/agent.test.ts), [a message sent while a speaker is thinking replaces that turn](../test/robustness.test.ts), [ending during a turn drops it and goes straight to the debrief](../test/robustness.test.ts) |
| Every transition that makes in-flight work stale bumps the epoch. | [interrupt stops the debate from any point and bumps the epoch](../test/core.test.ts), [a message sent mid-debate interrupts it and starts a response round](../test/core.test.ts) |
| A browser can't change the meeting's state. | [rejects state changes from the browser](../test/agent.test.ts) |
| Credit needs evidence: the blind spot must exist and the quote must be in the trainee's own words. | [rejects unknown ids, repeats and invented quotes](../test/core.test.ts) |
| A speaker can talk about a blind spot once the trainee has raised it. | [can discuss a blind spot you just raised, once the judge credits it](../test/coaching.test.ts), [still regenerates a draft about a blind spot you haven't found](../test/coaching.test.ts) |
| A failing or slow model never leaves the meeting stuck. | [a failing speaker hands the floor back with a banner, and the meeting goes on](../test/robustness.test.ts), [a speaker that times out says so](../test/robustness.test.ts), [a failed judge call doesn't leave the board stuck on reviewing](../test/robustness.test.ts), [a failed debrief still reveals the blind spots](../test/robustness.test.ts) |
| Spending stays inside the limits, including calls the app abandons. | [allows three meetings a day across everyone, then says when more open](../test/limits.test.ts), [wraps up running meetings once the app's daily neurons run out, and refuses new ones](../test/limits.test.ts), [wraps up a meeting that reaches its own neuron cap](../test/limits.test.ts), [charges a model call the app abandons, which Workers AI still bills](../test/robustness.test.ts) |
| A restart loses nothing. | [keeps history and the Decision Board after the agent restarts](../test/agent.test.ts), [a restart while preparing clears the spinner and gives the slot back](../test/robustness.test.ts), [settles a message whose judge task was lost](../test/robustness.test.ts) |
| Only meeting agents are reachable, by well-formed ids, from this site's pages. | [only reaches meeting agents, by well-formed ids](../test/routes.test.ts), [refuses other sites' pages](../test/routes.test.ts) |
| A meeting deletes itself a week after it opens. | [schedules its own deletion once](../test/robustness.test.ts) |
| The moderator diagram on this page is the one the code produces. | [is the one that reduce produces](../test/docs.test.ts) |

`npm run docs:check` checks that every test linked here exists under that name.

## Cost model

All figures come from one real meeting on real models (Dec 12, 2026; topic "Distributed rate limiter"). It ran 4 rounds; the trainee found 1 of 3 blind spots after 1 hint, which produced 1 write-up, then ended the meeting. The numbers are from the AI Gateway log, so they include the two abandoned calls. Neurons are Workers AI's billing unit: $0.011 per 1,000 on the Paid plan, and the Free plan includes 10,000 a day.

| Role | Model | Calls | Neurons | Share | Per call |
|---|---|---|---|---|---|
| Speaker turns | Llama 3.3 70B | 20 | 1,358.8 | 68% | 35–88, mean 68 |
| Judge | gpt-oss-120b | 4 | 215.3 | 11% | 43–62 |
| Scenario | Llama 3.3 70B | 1 | 172.8 | 9% | 173 |
| Debrief | Llama 3.3 70B | 1 | 93.3 | 5% | 93 |
| Write-up | gpt-oss-120b | 1 | 74.3 | 4% | 74 |
| Guard | GLM-4.7-Flash (at the time) | 18 | 47.3 | 2% | 2.3–3.1 |
| Hint | gpt-oss-120b | 1 | 30.2 | 2% | 30 |
| **Total** | | **46** | **1,992.0** | | ≈ $0.022 on Paid |

What this means:

- **Speaker turns are the cost.** A turn's input grows with the transcript: 670 tokens on the first, about 1,500 by round 4. That's why a turn costs ~68 neurons here, not the ~38 of the earlier short eval.
- **The over-blocking guard was expensive.** 20 speaker calls produced 4 published turns: the guard flagged 14 of 18 drafts, 3 turns fell back to the moderator after 3 drafts each, and the trainee cut off the rest. With today's guard (decision 5), the same meeting would come to roughly 10 speaker calls and 10 checks, about 1,400 neurons in all. That's an estimate from the per-call figures above, not a measurement.
- **The caps bind before the round limit does.** At ~1,400 neurons for 4 rounds, plus ~300 for each round after that (three answers to the trainee, their checks and a judge call), the 2,000-neuron cap per meeting ends a meeting after about 6 rounds, well before `MEETING_MAX_ROUNDS` (10). The daily cap of 8,000 covers 4 meetings that reach their cap, and the public deploy allows 3 a day.

## Open issues

- **The new guard isn't proven in a full meeting yet.** It went from 6 of 6 to 0 of 6 clean drafts flagged on the eval, without missing a leak, but a whole real meeting hasn't run on it.
- **The judge still credits some near-misses**: 2 of 11 in the eval. Both used a blind spot's vocabulary without its mechanism ("reject stale timestamps" counted as clock skew).
- **A reply lost in local dev.** One speaker call timed out in the app after 30 s, while the gateway logged it as finished in 8.2 s. It happened in local dev with the remote AI binding; I haven't reproduced it.
- **Blueprint quality still varies** between runs: some blind spots are generic ("Inconsistent view count", "Hot user bottleneck").
- **Voice input with a real microphone is untested.** The page's dictation path (mic button, live text, stop, send) was checked in Chrome with a stand-in recognizer. Chrome's real recognizer ignores Chrome's fake audio device, so a person still has to try it with a microphone.
- **Speaker comparison.** The Gemma 4 versus Llama 3.3 comparison ran with the old guard and should be run again with the new one.

## Code map

| Path | What it holds |
|---|---|
| [src/index.ts](../src/index.ts) | Routing: meeting ids and origins checked, `GET /api/quota` |
| [src/agent.ts](../src/agent.ts) | `MeetingRoomAgent`: lifecycle, callable methods, the debate loop, queued tasks, budgets |
| [src/meeting.ts](../src/meeting.ts) | The meeting's rules as pure functions: whom a speaker answers, hint targets, write-up scrubbing, crediting, the public debrief |
| [src/moderator.ts](../src/moderator.ts) | Turn order, pauses and phases: a transition table read by `reduce` |
| [src/guardrail.ts](../src/guardrail.ts) | The spoiler check (leak terms, then the guard model), the guard reply parser, the blueprint audit |
| [src/judge.ts](../src/judge.ts) | Verdict validation, the progress score |
| [src/models.ts](../src/models.ts) | Which model plays each role; timeouts, retries, usage reporting, friendly errors |
| [src/prompts.ts](../src/prompts.ts) | Scenario, speaker, guard, judge, hint, write-up and debrief prompts |
| [src/store.ts](../src/store.ts) | Every query on the meeting's private SQLite tables; migrations as data |
| [src/budget.ts](../src/budget.ts), [src/limits.ts](../src/limits.ts) | `DailyBudget`, and the four limits with their defaults |
| [src/schemas.ts](../src/schemas.ts) | Zod schemas, public state and event types, topic presets |
| [src/diagram.ts](../src/diagram.ts) | Derives the moderator diagram on this page from `reduce` |
| [src/fakes.ts](../src/fakes.ts) | Scripted models for the tests and `dev:fake` |
| [src/client/](../src/client/) | React UI: setup, debate feed, composer with voice input, Decision Board, debrief |
| [test/](../test/) | Unit and agent tests on the fake models |
| [eval/](../eval/) | Evals on real models |
| [scripts/](../scripts/) | Screenshots and GIFs, the diagram update, the docs check |
