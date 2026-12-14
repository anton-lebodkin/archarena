import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// `npm run dev:fake` runs the whole app on scripted fake models: no Workers AI,
// no remote proxy, no Cloudflare account needed. Good for working on the UI.
const fake = process.env.ARCHARENA_FAKE === "1";

export default defineConfig({
  resolve: {
    // The SDK's email support pulls in mimetext; nothing here sends email.
    alias: { mimetext: fileURLToPath(new URL("./src/stubs/mimetext.ts", import.meta.url)) },
  },
  // agents() transforms the @callable() decorators; it must run before React's plugin.
  plugins: [
    agents(),
    react(),
    cloudflare(
      fake
        ? {
            remoteBindings: false,
            // Fake meetings cost nothing, so the daily limit on meetings is lifted.
            config: (c) => ({ vars: { ...c.vars, USE_FAKE_MODELS: "true", FAKE_SPEAKER_DELAY_MS: "1400", DAILY_MEETING_LIMIT: "1000" } }),
          }
        : {},
    ),
  ],
});
