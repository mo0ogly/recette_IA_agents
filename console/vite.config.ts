import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Vite + Vitest configuration for the inspect_ia_agents console.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/setupTests.ts"],
    // Never collect the GitLab export snapshot (.gitlab-export/tree): it is a
    // read-only scrubbed mirror of the tree, its tests duplicate this suite.
    exclude: ["**/node_modules/**", "**/.gitlab-export/**", "**/dist/**"],
  },
});
