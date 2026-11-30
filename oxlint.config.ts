import base from "@canac/oxc-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [base],
  plugins: ["node"],
  ignorePatterns: ["test/fixtures"],
  rules: {
    "no-console": "off",
  },
});
