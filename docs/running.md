# Running, deploying and testing ArchArena

The [README](../README.md#quick-start) gets a meeting running on scripted fake models in four commands. This page covers everything after that: real models, deploying, the spending limits, and the tests, evals and docs checks.

You need Node.js 22.18 or later (or 24.11 or later).

## Fake models

```bash
npm run dev:fake
```

This runs everything locally on the scripted models in [src/fakes.ts](../src/fakes.ts). There's no Workers AI and no Cloudflare account, and meetings cost nothing, so the daily meeting limit is lifted. The fakes always play the "Real-time video view counter" scenario. Mention retries counting views twice, a viral video's hot partition, or counts lost in a failover, and the fake judge credits that blind spot.

## Real models

The Workers AI binding always runs remotely, even in local dev, so this needs two one-time steps:

1. Sign in: `npx wrangler login`.
2. Register your free `workers.dev` subdomain: Cloudflare dashboard → Workers & Pages. Local dev reaches Workers AI through a proxy Worker on your account, and it needs that subdomain.

Then:

```bash
npm run dev
```

Calls go through the AI Gateway named in `AI_GATEWAY_ID` (default `default`). If calls fail with a gateway error, create a gateway with that name under AI → AI Gateway, or point the var at one you already have. The gateway's Logs tab shows every call with its tokens, neurons and duration, which is the easiest way to see what a meeting cost.

## Deploy

```bash
npm run deploy
```

It deploys to `https://archarena.<your-subdomain>.workers.dev`. A public deploy is safe to leave open: the limits below stop anyone from spending more than the free allowance. To keep it to yourself, put it behind Cloudflare Access (the Worker's Settings → Domains & Routes).

A Durable Object request gets 30 s of CPU, and time spent waiting on models doesn't count. On the first deploy, the busiest call used 42 ms. The Free plan's 10 ms limit applies to the routing Worker, which only forwards requests.

## Limits

The Free plan gives the whole account 10,000 neurons a day and can't bill you: once they're used up, model calls fail until 00:00 UTC, and the app says so. A public demo shares that allowance between everyone, so the `DailyBudget` Durable Object ([src/budget.ts](../src/budget.ts)) enforces four vars from `wrangler.jsonc`:

| Var | Default | What happens |
|---|---|---|
| `DAILY_MEETING_LIMIT` | 3 | Meetings that can start per UTC day, across all visitors. The next one is refused, with the time until 00:00 UTC. A meeting that fails to prepare gives its slot back. |
| `DAILY_NEURON_CAP` | 8000 | Once the app has used this much today, running meetings wrap up and go to the debrief. The other 2,000 leave room for your own testing. |
| `MEETING_NEURON_CAP` | 2000 | One meeting wraps up once it has used this much: after about 6 rounds, as the [cost model](architecture.md#cost-model) shows. |
| `MEETING_MAX_ROUNDS` | 10 | One meeting wraps up after this many rounds. |

`GET /api/quota` returns today's count, and the start screen shows it. A model call the app abandons (because of Interrupt or a timeout) is still billed by Workers AI, so it's charged against these limits at the most it could cost.

## Tests

```bash
npm test             # agent, rules and UI-helper tests on fake models; no network
npm run typecheck
npm run build
```

The tests run inside the Workers runtime ([@cloudflare/vitest-plugin](https://developers.cloudflare.com/workers/testing/vitest-integration/)) against scripted models, so they're fast and free. Each guarantee they enforce is listed in [architecture.md](architecture.md#guarantees).

## Evals on real models

These call real models and spend free neurons, so run them on purpose. Each prints its full output and a summary line.

| Command | What it measures | Neurons per run |
|---|---|---|
| `npm run eval:live` | Blueprint audits, speaker JSON failures, leaks, fallbacks, latency; judge recall on explicit mentions; abort latency | ~2,500 |
| `npm run eval:judge` | The judge on 25 messages: paraphrased hits it should credit, near-misses it shouldn't | ~780 |
| `npm run eval:blueprint` | Blueprint quality, scored by a grader calibrated against hand labels; old prompt against the current one | ~1,300 to ~2,200 |
| `npm run eval:guard` | The guard on 10 drafts: real answers to the trainee it should pass, paraphrased leaks it should catch | ~180 |

Their latest outputs are saved in [docs/evidence](evidence/README.md).

## Pictures and docs

```bash
npm run dev:fake                    # in one terminal
npm run media                       # in another: screenshots and GIFs into docs/media
npm run docs:diagram                # regenerate the moderator diagram after changing src/moderator.ts
npm i --no-save mermaid@12.4.1      # once; Mermaid is large, so it isn't in package.json
npm run docs:check                  # links, anchors, test titles, Mermaid syntax
```

`npm run media` and `npm run docs:check` use Playwright's Chromium (`npx playwright install chromium`). Set `PLAYWRIGHT_CHANNEL=chrome` to use an installed Google Chrome instead.

CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) runs all of this except the evals on every push. One job follows the README's quick start in a fresh checkout and drives a whole fake meeting in a browser.
