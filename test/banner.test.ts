import assert from "node:assert/strict";
import { test } from "node:test";
import { addBanner, removeBanner } from "../src/banner.ts";

const url = "https://github.com/canac/evergreen/actions/runs/1";
const body =
  "## Resolved\n\nNone\n\n## Instructions\n\nComment `evergreen update` to update this PR.\n";

await test("the banner goes last and links to the run", () => {
  const updated = addBanner(body, url);
  assert.ok(updated.startsWith(body.trimEnd()));
  assert.match(
    updated.slice(body.trimEnd().length),
    /^\n\n<!--.*-->\n\n_\[Evergreen is updating this PR\.\.\.\]\(https:\/\/github\.com\/canac\/evergreen\/actions\/runs\/1\)_\n\n<!--.*-->\n$/,
  );
});

await test("a banner left by a cancelled run is replaced", () => {
  const updated = addBanner(addBanner(body, `${url}23`), url);
  assert.equal(updated, addBanner(body, url));
});

await test("removing the banner restores the body", () => {
  assert.equal(removeBanner(addBanner(body, url)), body);
});

await test("removing the banner keeps text added around it", () => {
  const edited = `Note above\n\n${addBanner(body, url)}\nNote below\n`.replaceAll("\n", "\r\n");
  const removed = removeBanner(edited);
  assert.match(removed, /^Note above/);
  assert.match(removed, /Note below\s*$/);
  assert.doesNotMatch(removed, /is updating|<!--/);
});

await test("a body without a banner is left alone", () => {
  assert.equal(removeBanner(body), body);
  assert.equal(removeBanner(""), "");
});
