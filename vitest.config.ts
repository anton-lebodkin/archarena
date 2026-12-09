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
      miniflare: { bindings: { USE_FAKE_MODELS: "true" } },
    }),
  ],
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
