import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

// The live eval calls real Workers AI models through your account and the AI
// Gateway. It uses about 2,500 neurons per run (a quarter of the free daily
// allowance). Run it on purpose: `npm run eval:live`.
export default defineConfig({
  plugins: [
    agents(),
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: true,
      miniflare: { bindings: { USE_FAKE_MODELS: "false" } },
    }),
  ],
  test: {
    include: ["eval/**/*.eval.ts"],
    // Vitest picks a "minimal" reporter when an agent runs it, and that hides
    // logs from passing tests. The eval's whole output is its logs.
    reporters: ["verbose"],
    silent: false,
    testTimeout: 900_000,
    hookTimeout: 900_000,
    fileParallelism: false,
  },
});
