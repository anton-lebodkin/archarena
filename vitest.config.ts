import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    agents(),
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach Cloudflare from tests: no remote AI binding, no account needed.
      remoteBindings: false,
      // Tests never call a real model: the agent uses scripted fakes instead.
      // MEETING_MAX_ROUNDS is lowered so the round cap can be reached in a test.
      miniflare: { bindings: { USE_FAKE_MODELS: "true", MEETING_MAX_ROUNDS: "3" } },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    // Every file shares the one app-wide DailyBudget and the fakes' settings, so files run one at a time.
    fileParallelism: false,
  },
});
