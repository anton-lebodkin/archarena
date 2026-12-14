# Evidence

The figures in [architecture.md](../architecture.md) come from these files. All of them were produced on Dec 12, 2026, on real models (Workers AI behind AI Gateway), with the code in this repository at the time.

## One real meeting

Topic "Distributed rate limiter", meeting `233702f6a940c4b1`, run locally with `npm run dev`. It lasted 4 rounds. The trainee sent 4 messages and found 1 of 3 blind spots after 1 hint, which produced 1 write-up. The trainee interrupted once, and one speaker call timed out.

| File | What it is | How it was made |
|---|---|---|
| [frames.jsonl](frames.jsonl) | Every WebSocket frame a second browser received, one per line: `{"t": ms since connecting, "frame": …}`. 127 frames over 322 s, ending with the debrief. | [scripts/record-frames.ts](../../scripts/record-frames.ts), connected before the meeting started |
| [usage-log.csv](usage-log.csv) | The app's own record of each model call: role, model, tokens and neurons. 44 calls, 1,859.4 neurons. | Exported from the meeting's private `usage_log` table |
| [gateway-log.csv](gateway-log.csv) | AI Gateway's log of the same meeting: 46 calls, 1,992.0 neurons. Each row is matched to its role by its token counts. `in_app_usage_log` says whether the app recorded it: the two `no` rows are the call Interrupt abandoned and the call that timed out. | Read from the AI Gateway logs, then matched to the usage log |

## Evals

| File | What it measures | Command |
|---|---|---|
| [guard-eval.txt](guard-eval.txt) | Five spoiler guards on the same 10 drafts: 6 real answers to the trainee from the meeting above (which should pass) and 4 paraphrased leaks (which should be caught) | `npm run eval:guard` ([eval/guard.eval.ts](../../eval/guard.eval.ts)); the run before the switch, when it compared five candidates |
| [judge-eval.txt](judge-eval.txt) | The judge (gpt-oss-120b) on 25 messages across 5 scenarios: 14 paraphrased hits it should credit, 11 near-misses it shouldn't | `npm run eval:judge` ([eval/judge.eval.ts](../../eval/judge.eval.ts)) |
| [blueprint-eval-before.txt](blueprint-eval-before.txt) | The grader's calibration against 9 hand-labelled blind spots, then 5 blueprints from the old scenario prompt | `npm run eval:blueprint` ([eval/blueprint.eval.ts](../../eval/blueprint.eval.ts)) |
| [blueprint-eval-after.txt](blueprint-eval-after.txt) | 5 blueprints from the current scenario prompt, graded by the same grader | `npm run eval:blueprint` |

The fixtures the evals read are in [eval/fixtures](../../eval/fixtures/).

Model calls in an eval vary from run to run, so a rerun won't reproduce these files exactly. What should hold is the summary lines: leaks caught, hits credited, blind spots graded strong.
