# Prompts

I built ArchArena with Claude Code. These are my prompts, in order, from choosing what to build to the docs. Most of the work happened between them: Claude researched, planned, asked questions and ran the checks, and I answered.

- Each prompt is quoted as I sent it, typos included.
- A note in italics gives the question a short reply answered.
- Left out: slash commands that only switched the model or compacted the context, shell commands I ran myself, a dashboard link with my account id, and a few messages and answers that weren't about the project. `[…]` marks a cut inside a prompt.

## December 8: choosing what to build

```text
Build a type of [AI-powered application](https://agents.cloudflare.com/) on Cloudflare. An AI-powered application should include the following components:

* LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
* Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
* User input via chat or voice (recommend using Pages or Realtime)
* Memory or state

I want a deeper version of this task, not a bigger one. Before rewriting it: (1) say what a top professional in this field would do here that I’m not asking for; (2) name the rawest material they would start from instead of what has already been digested for me; (3) name the specific methods and tools they would use; (4) say what, other than you or me, would show the result is right. Then rewrite my prompt to ask for exactly that.

Find additional documentation here https://developers.cloudflare.com/agents/

For now investigate and let's brainstorm what types of AI apps we can develop or host there
```

```text
Can we build system design coach?
```

*Answer to: which of the brainstormed app ideas should I plan first?*

```text
I'm afraid this would be expensive. I want to build a tool I would use
```

```text
I want to build a whiteboard tool like excalidraw where user creates a room, sends invite to others, they can join the room and collaborate together
```

````text
# Project Specification: "ArchArena" — Multi-Agent System Design & Critical Thinking Simulator

## Overview
Build a real-time, interactive System Design & Critical Thinking simulator powered by **Cloudflare Agents SDK** (`agents`), **Cloudflare Workers**, **SQLite-backed Durable Objects**, and **Cloudflare AI Gateway**. 

Instead of a standard 1-on-1 chatbot, the app puts the user into a simulated "Architecture Review Meeting" where specialized AI engineer personas debate a technical problem, intentionally leave critical blind spots, and pause for the user to intervene, spot flaws, and steer the architecture.

---

## Core Architecture & Stack
- **Backend / Orchestration:** Cloudflare Workers + Cloudflare Agents SDK (`Agent` class backed by Durable Objects with SQLite storage and WebSocket Hibernation).
- **AI Routing:** Cloudflare AI Gateway (supporting hybrid model routing: fast/cheap models like `Llama 3.2 3B` / `GLM 4.7 Flash` via Workers AI for guardrails, and `Gemini 2.5 Flash` / `GPT-4o-mini` / `Claude Sonnet` for reasoning and debate).
- **Frontend:** Lightweight React / TypeScript SPA connecting via WebSockets (`useAgent` hook from `agents/react`) with real-time streaming, a live "Decision Board" sidebar, and an "Interrupt" button.

---

## Agent Roles & "Closed Envelope" Mechanics
To prevent LLMs from spoiling the answers on any topic, separate **Scenario Generation** from **Live Debate**:

1. **Scenario Generator (Setup Phase):**
   - Takes a user-provided topic (e.g., *"Real-time video view counter"*, *"Distributed rate limiter"*, *"Collaborative whiteboard sync"*).
   - Generates a hidden JSON `ScenarioBlueprint` stored in Durable Object state (never exposed in full to speaker agents):
     - `publicBrief`: Problem statement, scale constraints, and budget limits.
     - `targetBlindSpots`: 3 critical architectural flaws/trade-offs the user must uncover (e.g., *idempotency on retries*, *hot partition skew*, *split-brain data loss*).
     - `personaCards`: Strict, narrow role instructions for each speaker, including explicit negative constraints (`forbiddenTopics`) so they stay biased and blind to the target flaws.

2. **Speaker Agents (Debate Participants):**
   - **The Pragmatist (Product/Speed):** Advocates for simple, fast-to-ship solutions (monolith, basic SQL, synchronous REST). Blind to scale bottlenecks and race conditions.
   - **The Over-Engineer (Scale/Hype):** Pushes distributed complexity immediately (Kafka, microservices, multi-region caching). Blind to operational overhead, cost, and consistency edge cases.
   - **The Paranoid SRE (Reliability/Security):** Focuses on failure modes, data loss, and network partitions, often blocking progress without offering pragmatic compromises.
   - **Strict Structured Output:** Speakers must output JSON containing:
     - `coreProposal`: Max 2 sentences proposing a concrete step.
     - `attackOnOpponent`: Max 1 sentence critiquing the previous speaker.
     - `intentionalFlaw`: Hidden field forcing the model to explicitly log what edge case it is ignoring right now.

3. **Spoiler Guardrail (Lightweight Check):**
   - Before broadcasting a speaker's turn over WebSocket, run a fast binary check using a small Workers AI model: *"Does this text mention or hint at any item in `targetBlindSpots`?"*
   - If `true`, reject and regenerate the turn with a strict negative constraint.

4. **Shadow Judge & Moderator (Orchestrator DO):**
   - **Moderator:** Manages turn-taking, tracks `tensionLevel` (auto-pausing after 2–3 back-and-forth turns to hand the floor to the user), and supports real-time `USER_INTERRUPT` via `AbortController` when the user clicks "Interrupt" mid-stream.
   - **Shadow Judge:** Runs asynchronously after each user input to evaluate if the user identified any `targetBlindSpots` or proposed a valid trade-off, updating the live `DecisionBoard` and `progressScore` in state.

---

## Durable Object State Schema (`MeetingRoomState`)
```typescript
export interface MeetingRoomState {
  phase: 'setup' | 'debating' | 'awaiting_user' | 'debrief';
  publicBrief: string;
  targetBlindSpots: Array<{
    id: string;
    concept: string;
    description: string;
    uncoveredByUser: boolean;
  }>;
  personaCards: Record<'pragmatist' | 'overengineer' | 'sre', {
    stance: string;
    forbiddenTopics: string[];
  }>;
  messages: Array<{
    id: string;
    speaker: 'pragmatist' | 'overengineer' | 'sre' | 'moderator' | 'user';
    content: string;
    timestamp: number;
  }>;
  decisions: Array<{
    id: string;
    summary: string;
    tradeOffAcknowledged: string;
  }>;
  tensionCount: number;
}

Key User Flows to Implement

1. Start Session: User enters a System Design topic or picks a preset -> DO generates `ScenarioBlueprint` -> Moderator opens the meeting -> Pragmatist and Over-Engineer exchange 2 opening arguments -> Moderator pauses and prompts the user.
2. Interrupt & Intervene: User can either wait for their turn or click "Interrupt" during an active LLM stream (canceling generation immediately) to inject their architectural critique or compromise.
3. Live Decision Board & Debrief: Side panel updates in real time with agreed architectural decisions. Once the user uncovers the blind spots or ends the meeting, the Shadow Judge generates a structured critique of the user's critical thinking, missed edge cases, and communication clarity.

Implementation Deliverables
Please scaffold this project cleanly with:

1. `wrangler.jsonc` configured for Durable Objects (with SQLite migrations), Workers AI binding, and AI Gateway.
2. `src/agent.ts`: Full `MeetingRoomAgent` implementation extending `Agent` from `agents`, including WebSocket message handlers, `AbortController` stream interruption, spoiler guardrail check, and structured LLM calls.
3. `src/prompts.ts`: Modular system prompts for the Scenario Generator, Speaker Personas, Spoiler Guardrail, and Shadow Judge.
4. `src/client/`: Minimal, clean React UI showing the live debate feed, speaker avatars/badges, real-time streaming text, "Interrupt" button, and the live Decision Board.
````

*Pasted: the spec I settled on. Claude checked it against Cloudflare's docs and changed it where the docs showed it would break, for example keeping the hidden blind spots out of the state the Agents SDK syncs to every browser.*

## December 9: first runs on real models, and the deploy

```text
Yes, run it
```

*Answer to: run the live model eval on my Cloudflare account?*

```text
Done, rerun it
```

*Answer to: rerun the eval once your workers.dev subdomain is registered? The eval needed one.*

```text
so should I rename it to archarena?
```

```text
rename the subdomain to archarena with extension
```

```text
Signed in
```

*Answer to: sign in to Cloudflare in the Chrome tab I opened, then tell me? Claude renamed the subdomain in the dashboard.*

```text
should be signed in
```

```text
Yes, run a meeting
```

*Answer to: run one full meeting in the app on real models now?*

```text
Deploy it
```

*Answer to: deploy ArchArena to your workers.dev subdomain?*

```text
Leave it public
```

*Answer to: turn on Cloudflare Access for the live site? A daily limit on meetings came next instead.*

## December 9: review, coaching and voice

```text
start the review flow in terms of code quality, conformity to modern practices, if we utilize cloudflare services according to their best practices, ux/ui issues

create github repo, make sure not to post any pii, env files, etc
```

```text
Fix all

Make daily limit of 2-3 meetings so it would fix a free plan and available for external test
```

*After the review found two high-severity gaps (anyone could drain the daily model allowance or create unlimited meetings) and a list of smaller ones.*

```text
Lets update the product to match best practices from the hellointerview https://www.hellointerview.com/learn/system-design/in-a-hurry/delivery

Think if we need to change roles, or depth of discussion, scope, discussion topics
```

```text
I want you to make better github readme. With the screenshots after the redesign. Architecture docs, diagrams, clear and simple explanation of the crucial business logic, product, architecture details. 

I want a deeper version of this task, not a bigger one. Before rewriting it: (1) say what a top professional in this field would do here that I’m not asking for; (2) name the rawest material they would start from instead of what has already been digested for me; (3) name the specific methods and tools they would use; (4) say what, other than you or me, would show the result is right. Then rewrite my prompt to ask for exactly that.
```

```text
1. Add message entering by voice
2. When weak spot is found you should describe what we found and describe it carefully in simple clear terms in architecture book style like DDIA. 
3. Add hint capability
4. Fix layout
5. Actors feel like they continue reiterating their points and don't react to my points
```

*Sent with two screenshots of the live site: the debrief and the engineers' replies.*

```text
Commit the working tree changes with a sensible message.
```

```text
/create-pr
```

```text
remove claude co-author and generated by claude code messages

refactor the code to be declarative functional style, modern, clean, concise

after that done, open PR

 and /code-review
```

```text
After the redesign ships, rewrite the docs for three readers: […], an engineer judging the design, and someone who wants to run it.

* Keep the README short: a one-line pitch, a GIF of cutting in mid-turn, three technically interesting points, a quick start in fake mode, and links.
* Put depth in docs/architecture.md:
   * a context/container diagram;
   * a sequence diagram of one speaker turn, including the spoiler guard and the epoch check;
   * a moderator state diagram derived from `reduce`;
   * the key decisions, each with the evidence that drove it;
   * the guarantees the system makes, each linked to the test that enforces it;
   * a cost model built from a real meeting's usage log.

Work from the code, a recorded WebSocket frame log, usage logs, eval output and traces, not from existing summaries. Generate the screenshots and the GIF with a committed Playwright script, in light and dark mode.
Prove it with:

* a fresh-clone CI job that runs the quick-start commands;
* link and diagram checks;
* a test that keeps the moderator diagram in sync with `reduce`;
* one cold reader who gets a meeting running from the README alone.
```

*Pasted: Claude's rewrite of my README request above, which I sent back as the docs brief.*

## December 12: review fixes and the docs

```text
Fix them
```

*Answer to: should I fix the review findings on the refactor PR?*

```text
we are not doing hello interview redesign

finish readme makeover and finalize all not checked yet points

Not checked yet

* The reworked speaker prompt (reactions, no repeats), hints and write-ups on real models: so far only the scripted fakes have run them. The hint and write-up costs above are estimates.
* Voice input with a real microphone.
* Whether an aborted Workers AI call is still billed: compare the AI Gateway logs.
* The judge on more topics than the two in `eval/judge.eval.ts`.
* Blueprint quality varies between runs. Some blind spots are strong (clock skew in a rate limiter); others are thin (counter overflow in a view counter) or muddled ("remote allowance overcount" in a rate limiter).
```

*The pasted list is the "Not checked yet" section of the README at the time.*

## December 14: shipping the docs

```text
Yes, push it
```

*Answer to: force-push the rewritten history, without the co-author lines, to GitHub?*

```text
Yes, open a PR
```

*Answer to: commit the docs work and open a PR so CI runs?*
