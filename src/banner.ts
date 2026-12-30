// Shows or hides the "Evergreen is updating this PR" banner on the repo's open Evergreen PR.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const start = "<!-- evergreen:updating -->";
const end = "<!-- /evergreen:updating -->";

export const removeBanner = (body: string) =>
  body.replaceAll(new RegExp(String.raw`\s*${start}[\s\S]*?${end}`, "g"), "");

/** Puts the banner at the end of the body, replacing one left by a cancelled run. */
export const addBanner = (body: string, runUrl: string) =>
  `${removeBanner(body).trimEnd()}\n\n${start}\n\n_[Evergreen is updating this PR...](${runUrl})_\n\n${end}\n`;

const gh = (args: string[], input?: string) =>
  execFileSync("gh", ["api", ...args], { encoding: "utf-8", input }).trimEnd();

if (import.meta.main) {
  const { REPO, BRANCH, RUN_URL = "", PR, GITHUB_OUTPUT = "" } = process.env;
  const [owner] = (REPO ?? "").split("/");

  const edit = (pr: string, change: (body: string) => string) => {
    const path = `repos/${REPO}/pulls/${pr}`;
    const body = gh([path, "--jq", '.body // ""']);
    const changed = change(body);
    if (changed !== body) {
      gh(
        [path, "--method", "PATCH", "--silent", "--input", "-"],
        JSON.stringify({ body: changed }),
      );
    }
  };

  if (PR) {
    edit(PR, removeBanner);
  } else {
    const pr = gh([
      `repos/${REPO}/pulls?state=open&head=${owner}:${BRANCH}`,
      "--jq",
      ".[0].number // empty",
    ]);
    if (pr) {
      // Set first, so a failed edit still gets cleaned up.
      appendFileSync(GITHUB_OUTPUT, `pr=${pr}\n`);
      edit(pr, (body) => addBanner(body, RUN_URL));
    }
  }
}
