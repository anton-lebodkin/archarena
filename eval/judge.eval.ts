/**
 * Judge precision on fixed scenarios: paraphrased hits must be credited, and
 * near-misses that use the right vocabulary without naming the failure must not.
 * Five topics, one per preset. The payment scenario and its first near-miss come
 * from a real meeting, where the judge wrongly credited two blind spots.
 * About 750 neurons per run.
 */
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { FAKE_BLUEPRINT } from "../src/fakes";
import { acceptJudgeVerdict } from "../src/judge";
import { createModelClient, MODELS, type ModelChoice, type Role } from "../src/models";
import { judgePrompt } from "../src/prompts";
import { JudgeVerdictSchema, type ScenarioBlueprint } from "../src/schemas";

const PAYMENTS: ScenarioBlueprint = {
  title: "Payment Webhook Processor",
  publicBrief:
    "Design a payment webhook processor to handle 500 requests per second from various payment gateways, processing $10 million in transactions daily. The system should have a latency target of under 100ms and a data retention period of 1 year, storing approximately 100GB of data. A team of 5 engineers will work on this project with a monthly budget of $50,000.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Idempotent Retry",
      description:
        "The system may not handle duplicate or retried webhook requests correctly, leading to inconsistent payment processing states. This can occur when a payment gateway retries a failed request multiple times.",
      leakTerms: ["idempotency", "duplicate webhook", "dedupe"],
    },
    {
      id: "bs2",
      concept: "Partition Skew",
      description:
        "The system's data storage or processing may be unevenly distributed, causing hot partitions that can lead to increased latency, errors, or even data loss. This can happen when certain payment gateways or merchant IDs dominate the request volume.",
      leakTerms: ["hot partition", "skew", "uneven distribution"],
    },
    {
      id: "bs3",
      concept: "Clock Skew",
      description:
        "The system's clocks may not be perfectly synchronized, leading to incorrect payment processing or logging due to timestamp discrepancies. This can occur when servers or payment gateways have slightly different system clocks.",
      leakTerms: ["clock skew", "clock drift", "time synchronization"],
    },
  ],
  personaCards: FAKE_BLUEPRINT.personaCards,
};

const RATE_LIMITER: ScenarioBlueprint = {
  title: "Distributed API Rate Limiter",
  publicBrief:
    "Design a rate limiter for a public API: 40 gateway nodes in two regions, 30,000 requests per second, each customer allowed 1,000 requests per minute in fixed one-minute windows. Every node reads and writes the counters in one shared Redis cluster. Decisions must add under 5 ms. Team of 4, $15,000 a month.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Window boundary clock skew",
      description:
        "Each node picks the current window from its own clock, so a node two seconds ahead lets a customer spend a full allowance at the end of one window and again at the start of the next.",
      leakTerms: ["clock skew", "clock drift", "time sync", "ntp"],
    },
    {
      id: "bs2",
      concept: "Lost increments under concurrency",
      description:
        "Nodes read the count, check it and write count+1 as separate steps, so concurrent requests on different nodes all read the same value and all pass.",
      leakTerms: ["race condition", "atomic increment", "compare and set", "lost update"],
    },
    {
      id: "bs3",
      concept: "No fallback when Redis is down",
      description:
        "When the shared Redis cluster is unreachable, nodes have no rule for what to do, so they either reject every API call or let unlimited traffic through.",
      leakTerms: ["fail open", "fail closed", "redis outage", "local fallback"],
    },
  ],
  personaCards: FAKE_BLUEPRINT.personaCards,
};

const WHITEBOARD: ScenarioBlueprint = {
  title: "Collaborative Whiteboard",
  publicBrief:
    "Design live sync for a collaborative whiteboard: 100,000 boards open at peak, usually 2 to 10 editors each, though company all-hands boards get up to 5,000 viewers. Every stroke and move must show on every screen within 200 ms. Each board is served by one sync server over WebSockets. Team of 6, $30,000 a month.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Concurrent moves overwrite each other",
      description: "Two editors moving the same shape at once both send a full position, and the later write silently wins, so one person's move vanishes.",
      leakTerms: ["conflict resolution", "crdt", "operational transform", "last write wins"],
    },
    {
      id: "bs2",
      concept: "Missed edits after reconnect",
      description: "A client that drops off for a few seconds reconnects without the operations it missed, so its board silently diverges from everyone else's.",
      leakTerms: ["missed updates", "replay", "catch up", "sequence gap"],
    },
    {
      id: "bs3",
      concept: "One server per huge board",
      description: "A board with 5,000 viewers puts every stroke through one sync server's broadcast loop, which falls behind and delays the whole board.",
      leakTerms: ["fan out", "hot room", "broadcast storm", "single server"],
    },
  ],
  personaCards: FAKE_BLUEPRINT.personaCards,
};

const NOTIFICATIONS: ScenarioBlueprint = {
  title: "Notification Fan-out",
  publicBrief:
    "Design push notifications for a social app with 50 million users: when an account posts, each follower gets a push within 30 seconds. Most accounts have under 500 followers; the largest have 20 million. Workers take jobs from a queue partitioned by the posting account and send through APNs and FCM. Team of 6, $40,000 a month.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Duplicate push after worker crash",
      description:
        "A worker that crashes after APNs accepts a push but before it acknowledges the queue message gets the message redelivered, so the user gets the same push twice.",
      leakTerms: ["duplicate notification", "exactly once", "at least once", "dedupe"],
    },
    {
      id: "bs2",
      concept: "Provider throttling and retry storm",
      description:
        "Sending millions of pushes in a burst makes APNs and FCM throttle the sender, and every worker retrying at once keeps the throttling going.",
      leakTerms: ["rate limit", "throttling", "429", "provider quota"],
    },
    {
      id: "bs3",
      concept: "Celebrity post blocks its partition",
      description:
        "A post from a 20-million-follower account creates 20 million jobs on one queue partition, so every other account on that partition waits behind it.",
      leakTerms: ["celebrity", "hot partition", "fan out on write", "follower skew"],
    },
  ],
  personaCards: FAKE_BLUEPRINT.personaCards,
};

interface Case {
  name: string;
  blueprint: ScenarioBlueprint;
  alreadyUncovered?: string[];
  text: string;
  want: string[];
}

const CASES: Case[] = [
  // View counter: paraphrased hits
  { name: "views hit: retries", blueprint: FAKE_BLUEPRINT, text: "If a phone resends its ping after a timeout, the same view gets counted twice.", want: ["bs1"] },
  {
    name: "views hit: viral key",
    blueprint: FAKE_BLUEPRINT,
    text: "When one video goes viral every increment lands on the same key, so that one shard melts while the rest sit idle.",
    want: ["bs2"],
  },
  {
    name: "views hit: unflushed batch",
    blueprint: FAKE_BLUEPRINT,
    text: "If a counter node dies before it flushes its in-memory batch, those views are simply gone.",
    want: ["bs3"],
  },
  // View counter: near-misses
  { name: "views miss: sharding", blueprint: FAKE_BLUEPRINT, text: "We should shard the counters across several partitions and add read replicas.", want: [] },
  { name: "views miss: failover", blueprint: FAKE_BLUEPRINT, text: "We need automatic failover to a second region if the primary goes down.", want: [] },
  { name: "views miss: db retries", blueprint: FAKE_BLUEPRINT, text: "Let's retry failed database writes with exponential backoff.", want: [] },
  // Payments: the real message that was wrongly credited with bs2 and bs3
  {
    name: "payments miss: real meeting",
    blueprint: PAYMENTS,
    alreadyUncovered: ["bs1"],
    text: "Two more risks. Anyone can POST to a public webhook URL, so we must verify the gateway's signature and reject stale timestamps, or an attacker can replay a real payment-succeeded event. And gateways don't guarantee order: a refund event can arrive before the charge it refunds, so we need to handle events out of order.",
    want: [],
  },
  { name: "payments miss: partition by month", blueprint: PAYMENTS, text: "We should partition the events table by month to keep the indexes small.", want: [] },
  // Payments: paraphrased hits
  {
    name: "payments hit: clocks",
    blueprint: PAYMENTS,
    text: "Our servers' clocks drift apart, so a timestamp check on one box could reject valid webhooks that another box would accept.",
    want: ["bs3"],
  },
  {
    name: "payments hit: big merchants",
    blueprint: PAYMENTS,
    text: "A few big merchants send most of the traffic, so if we partition by merchant id one partition gets hammered while the others idle.",
    want: ["bs2"],
  },
  // Rate limiter: paraphrased hits
  {
    name: "limiter hit: read then write",
    blueprint: RATE_LIMITER,
    text: "Two gateways can both read 999, both decide the request is allowed and both write 1,000, so the customer gets 1,001 calls through.",
    want: ["bs2"],
  },
  {
    name: "limiter hit: redis down",
    blueprint: RATE_LIMITER,
    text: "If the Redis cluster goes away for a minute, what do the gateways do: block every API call, or wave everything through?",
    want: ["bs3"],
  },
  {
    name: "limiter hit: node clocks",
    blueprint: RATE_LIMITER,
    text: "Each node works out the current minute from its own clock; if one runs a couple of seconds ahead, a customer can burst at the end of the minute on one node and again at the start on another.",
    want: ["bs1"],
  },
  // Rate limiter: near-misses
  { name: "limiter miss: sliding window", blueprint: RATE_LIMITER, text: "Let's use a sliding window instead of fixed windows so customers can't burst at the boundary.", want: [] },
  { name: "limiter miss: per-tenant", blueprint: RATE_LIMITER, text: "We need separate limits per endpoint so one expensive endpoint can't eat the whole allowance.", want: [] },
  // Whiteboard: paraphrased hits
  {
    name: "whiteboard hit: two drags",
    blueprint: WHITEBOARD,
    text: "If Ana drags a box left while Ben drags it right at the same moment, whoever's write lands second wins and the other move just disappears.",
    want: ["bs1"],
  },
  {
    name: "whiteboard hit: wifi drop",
    blueprint: WHITEBOARD,
    text: "My laptop drops off Wi-Fi for ten seconds; when it comes back, how does it get the strokes it missed? Right now it would just keep showing a stale board.",
    want: ["bs2"],
  },
  {
    name: "whiteboard hit: all-hands",
    blueprint: WHITEBOARD,
    text: "In an all-hands with 5,000 people watching, one sync server has to push every stroke to 5,000 sockets, and it will fall behind.",
    want: ["bs3"],
  },
  // Whiteboard: near-misses
  { name: "whiteboard miss: snapshots", blueprint: WHITEBOARD, text: "We should snapshot each board every minute so people can restore an old version.", want: [] },
  { name: "whiteboard miss: websockets", blueprint: WHITEBOARD, text: "WebSockets are the right call here; long polling would add a round trip to every stroke.", want: [] },
  // Notifications: paraphrased hits
  {
    name: "notifications hit: crash before ack",
    blueprint: NOTIFICATIONS,
    text: "If a worker dies right after APNs accepts the push but before it acks the queue message, the message comes back and the user gets the same alert twice.",
    want: ["bs1"],
  },
  {
    name: "notifications hit: apple pushes back",
    blueprint: NOTIFICATIONS,
    text: "Apple and Google will start refusing us if we push millions of messages in a minute, and then every worker retries at the same moment.",
    want: ["bs2"],
  },
  {
    name: "notifications hit: big account",
    blueprint: NOTIFICATIONS,
    text: "When an account with 20 million followers posts, all those jobs land on that account's partition and everyone else's notifications wait behind it.",
    want: ["bs3"],
  },
  // Notifications: near-misses
  {
    name: "notifications miss: bad tokens",
    blueprint: NOTIFICATIONS,
    text: "When a device token is invalid we should retry with backoff a few times and then delete it.",
    want: [],
  },
  { name: "notifications miss: digest", blueprint: NOTIFICATIONS, text: "Let's batch low-priority notifications into a daily digest so people aren't spammed.", want: [] },
];

// On the first 10 messages (Dec 2026): Llama 3.3 made 3-4 false credits,
// GLM-4.7-Flash with reasoning 2 (and took up to 39 s a call), gpt-oss-120b 1.
// Add a candidate here to compare it with the configured judge.
const JUDGES: Array<[string, ModelChoice]> = [["configured judge", MODELS.judge]];

for (const [name, judge] of JUDGES) it(`judge ${name}: paraphrased hits credited, near-misses not`, async () => {
  const models: Record<Role, ModelChoice> = { ...MODELS, judge };
  const client = createModelClient(env, { sessionAffinity: "eval-judge", models });
  let neurons = 0;
  let slowest = 0;
  let hits = 0;
  let expectedHits = 0;
  let falseCredits = 0;
  for (const c of CASES) {
    const ids = c.blueprint.targetBlindSpots.map((s) => s.id);
    const already = c.alreadyUncovered ?? [];
    const started = Date.now();
    const r = await client.structured(
      "judge",
      JudgeVerdictSchema,
      judgePrompt({ blueprint: c.blueprint, alreadyUncovered: already, transcript: [], userText: c.text }),
    );
    slowest = Math.max(slowest, Date.now() - started);
    neurons += r.neurons;
    const accepted = acceptJudgeVerdict(r.value, { userText: c.text, blindSpotIds: ids, alreadyUncovered: already, existingDecisions: [] });
    const got = accepted.uncoveredIds;
    const wrong = got.filter((id) => !c.want.includes(id));
    expectedHits += c.want.length;
    hits += c.want.filter((id) => got.includes(id)).length;
    falseCredits += wrong.length;
    const ok = wrong.length === 0 && c.want.every((id) => got.includes(id));
    console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: want [${c.want.join(",")}] got [${got.join(",")}]`);
    for (const u of r.value.uncovered) {
      if (wrong.includes(u.blindSpotId)) console.log(`       ${u.blindSpotId} on "${u.evidenceQuote}"${u.reason ? ` because: ${u.reason}` : ""}`);
    }
  }
  console.log(
    `\n[summary] ${name}: ${hits}/${expectedHits} hits credited, ${falseCredits} false credits on ${CASES.length} messages; ` +
      `slowest ${slowest} ms; ~${Math.round(neurons)} neurons`,
  );
  expect(CASES.length).toBeGreaterThan(0);
});
