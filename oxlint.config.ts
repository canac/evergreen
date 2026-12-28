import base from "@canac/oxc-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [base],
  plugins: ["node"],
  ignorePatterns: ["test/fixtures", "worker/worker-configuration.d.ts"],
  rules: {
    "no-console": "off",
  },
});
