/**
 * Records the README's pictures from a fake-model meeting, in light and dark mode:
 *
 *   docs/media/cut-in-<scheme>.gif     cutting in while a speaker is mid-turn
 *   docs/media/setup-<scheme>.png      the start screen
 *   docs/media/meeting-<scheme>.png    the feed and the Decision Board after a find
 *   docs/media/debrief-<scheme>.png    the debrief
 *
 * Start the app on fake models first, then run this in a second terminal:
 *
 *   npm run dev:fake
 *   npm run media                      # or: npx tsx scripts/record-media.ts http://localhost:5173
 *
 * Uses Playwright's Chromium (`npx playwright install chromium`); set
 * PLAYWRIGHT_CHANNEL=chrome to use an installed Google Chrome instead.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import gifenc from "gifenc";
import { chromium, type Page } from "playwright";
import { PNG } from "pngjs";

// gifenc is CommonJS without named exports Node can see.
const { applyPalette, GIFEncoder, quantize } = gifenc;

const base = process.argv[2] ?? "http://localhost:5173";
const OUT = "docs/media";
const VIEWPORT = { width: 1040, height: 660 };
/** The fake models always run this scenario (src/fakes.ts). */
const TOPIC = "Real-time video view counter";
/** Names the fake scenario's first blind spot, so the fake judge credits it. */
const CUT_IN = "Retries will double count views: a phone that resends after a timeout gets counted twice. Give each view an idempotency key.";
const FPS = 8;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Screenshots taken in a loop; each becomes a GIF frame shown for as long as it was on screen. */
function record(page: Page) {
  const frames: Array<{ png: Buffer; at: number }> = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const at = Date.now();
      frames.push({ png: await page.screenshot({ type: "png" }), at });
      await sleep(Math.max(0, 1000 / FPS - (Date.now() - at)));
    }
  })();
  return async (holdLastMs: number) => {
    running = false;
    await loop;
    return frames.map((f, i) => ({ png: f.png, ms: (frames[i + 1]?.at ?? f.at + holdLastMs) - f.at }));
  };
}

function writeGif(path: string, frames: Array<{ png: Buffer; ms: number }>) {
  // Identical neighbours become one longer frame.
  const merged = frames.reduce<typeof frames>((acc, f) => {
    const prev = acc.at(-1);
    if (prev?.png.equals(f.png)) prev.ms += f.ms;
    else acc.push({ ...f });
    return acc;
  }, []);
  // After the first frame, pixels that didn't change are transparent and the frame
  // is drawn over the last one, so each frame stores little more than what moved.
  const gif = GIFEncoder();
  const CLEAR = 255;
  let previous: Buffer | null = null;
  for (const f of merged) {
    const { data, width, height } = PNG.sync.read(f.png);
    const palette = quantize(data, 255);
    const index = applyPalette(data, palette);
    if (previous) {
      for (let p = 0; p < index.length; p++) {
        const o = p * 4;
        if (data[o] === previous[o] && data[o + 1] === previous[o + 1] && data[o + 2] === previous[o + 2]) index[p] = CLEAR;
      }
    }
    while (palette.length < 256) palette.push([0, 0, 0]);
    gif.writeFrame(index, width, height, { palette, delay: Math.round(f.ms), transparent: previous !== null, transparentIndex: CLEAR, dispose: 1 });
    previous = data;
  }
  gif.finish();
  writeFileSync(path, gif.bytes());
  return merged.length;
}

async function scene(scheme: "light" | "dark") {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: VIEWPORT, colorScheme: scheme, deviceScaleFactor: 1 });
  const shot = (name: string) => page.screenshot({ path: `${OUT}/${name}-${scheme}.png` });

  await page.goto(base);
  await page.getByRole("button", { name: TOPIC }).click();
  await shot("setup");
  await page.getByRole("button", { name: "Start meeting" }).click();

  // Start filming once the opening exchange is under way.
  await page.locator("article.bubble").first().waitFor({ timeout: 30_000 });
  const stop = record(page);

  // Draft a point during the pause, let them go on, and cut in once a speaker is mid-turn.
  const letThemContinue = page.getByRole("button", { name: "Let them continue" });
  await letThemContinue.waitFor({ state: "visible", timeout: 30_000 });
  await sleep(500);
  const box = page.getByRole("textbox", { name: "Your message" });
  await box.click();
  await box.pressSequentially(CUT_IN, { delay: 12 });
  await sleep(400);
  await letThemContinue.click();
  const cutIn = page.getByRole("button", { name: "Cut in" });
  await page.locator('article.bubble:not(.b-moderator)[aria-busy="true"]').last().waitFor({ timeout: 30_000 });
  await sleep(700);
  if (!(await cutIn.isVisible())) throw new Error("The speakers finished before the cut-in: nothing to film.");
  await cutIn.click();

  // The interrupted turn is dropped, a persona answers you, and the judge credits the find.
  await page.getByText("1 of 3 found").waitFor({ timeout: 30_000 });
  await letThemContinue.waitFor({ state: "visible", timeout: 30_000 });
  await page.locator('article.bubble[aria-busy="true"]').first().waitFor({ state: "detached", timeout: 30_000 });
  await sleep(1200);
  const frames = await stop(3000);
  const kept = writeGif(`${OUT}/cut-in-${scheme}.gif`, frames);
  await shot("meeting");

  await page.getByRole("button", { name: "End meeting" }).click();
  await page.getByRole("heading", { name: "The blind spots" }).waitFor({ timeout: 30_000 });
  await sleep(600);
  await shot("debrief");
  await browser.close();
  console.log(`${scheme}: ${frames.length} screenshots, ${kept} GIF frames`);
}

mkdirSync(OUT, { recursive: true });
for (const scheme of ["light", "dark"] as const) await scene(scheme);
