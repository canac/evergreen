import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Action, route } from "../src/route.ts";

const config = { OWNER: "canac", BOT_SLUG: "evergreen-canac", BOT_USER_ID: 360395640 };
const repository = (owner = "canac") => ({
  name: "budgeteer",
  owner: { login: owner },
  default_branch: "main",
});

const dispatches = (action: Action) => (action.type === "dispatch" ? action.repos : undefined);
const assertIgnored = (action: Action) => assert.equal(action.type, "ignore");

const push = (overrides: object = {}) => ({
  ref: "refs/heads/main",
  deleted: false,
  repository: repository(),
  commits: [{ added: [], modified: ["src/index.ts", "pnpm-lock.yaml"], removed: [] }],
  ...overrides,
});

const alert = (action: string, ecosystem = "npm", owner = "canac") => ({
  action,
  repository: repository(owner),
  alert: { dependency: { package: { ecosystem } } },
});

const comment = (overrides: Record<string, unknown> = {}) => ({
  action: "created",
  repository: repository(),
  issue: { pull_request: { url: "https://api.github.com/x" }, user: { id: 360395640 } },
  comment: {
    id: 7,
    body: "Thanks!\n  @evergreen-canac update  \r\n",
    author_association: "OWNER",
  },
  ...overrides,
});

const account = (login = "canac") => ({ account: { login } });

await describe("push", async () => {
  await test("dispatches when a root dependency file changes", () => {
    for (const list of ["added", "modified", "removed"]) {
      const commits = [
        { added: [], modified: [], removed: [] },
        { added: [], modified: [], removed: [], [list]: ["package.json"] },
      ];
      assert.deepEqual(dispatches(route("push", push({ commits }), config)), ["budgeteer"]);
    }
    assert.deepEqual(dispatches(route("push", push(), config)), ["budgeteer"]);
  });

  await test("dispatches when the commit list is empty", () => {
    assert.deepEqual(dispatches(route("push", push({ commits: [] }), config)), ["budgeteer"]);
  });

  await test("ignores nested and unrelated files", () => {
    const commits = [{ added: ["app/package.json"], modified: ["README.md"], removed: [] }];
    assertIgnored(route("push", push({ commits }), config));
  });

  await test("ignores other branches, deleted branches and other owners", () => {
    assertIgnored(route("push", push({ ref: "refs/heads/feature" }), config));
    assertIgnored(route("push", push({ ref: "refs/tags/main" }), config));
    assertIgnored(route("push", push({ deleted: true }), config));
    assertIgnored(route("push", push({ repository: repository("someone") }), config));
  });
});

await describe("dependabot_alert", async () => {
  await test("dispatches npm alerts that change what is vulnerable", () => {
    for (const action of ["created", "reopened", "reintroduced", "withdrawn"]) {
      assert.deepEqual(dispatches(route("dependabot_alert", alert(action), config)), ["budgeteer"]);
    }
  });

  await test("ignores other actions, ecosystems and owners", () => {
    assertIgnored(route("dependabot_alert", alert("dismissed"), config));
    assertIgnored(route("dependabot_alert", alert("fixed"), config));
    assertIgnored(route("dependabot_alert", alert("created", "pip"), config));
    assertIgnored(route("dependabot_alert", alert("created", "npm", "someone"), config));
  });
});

await describe("issue_comment", async () => {
  await test("dispatches and reacts to an update command", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      const payload = comment({
        comment: { id: 7, body: "@evergreen-canac update", author_association: association },
      });
      assert.deepEqual(route("issue_comment", payload, config), {
        type: "dispatch",
        repos: ["budgeteer"],
        comment: { repo: "budgeteer", id: 7 },
      });
    }
    assert.deepEqual(dispatches(route("issue_comment", comment(), config)), ["budgeteer"]);
  });

  await test("ignores comments that aren't an exact command line", () => {
    for (const body of [
      "@evergreen-canac update please",
      "@Evergreen-Canac update",
      "@evergreen-canac[bot] update",
      "please @evergreen-canac update",
    ]) {
      const payload = comment({ comment: { id: 7, body, author_association: "OWNER" } });
      assertIgnored(route("issue_comment", payload, config));
    }
  });

  await test("ignores untrusted authors, other PRs, issues, edits and other owners", () => {
    const body = "@evergreen-canac update";
    for (const association of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR"]) {
      const payload = comment({ comment: { id: 7, body, author_association: association } });
      assertIgnored(route("issue_comment", payload, config));
    }
    assertIgnored(
      route(
        "issue_comment",
        comment({ issue: { pull_request: { url: "x" }, user: { id: 1 } } }),
        config,
      ),
    );
    assertIgnored(route("issue_comment", comment({ issue: { user: { id: 360395640 } } }), config));
    assertIgnored(route("issue_comment", comment({ action: "edited" }), config));
    assertIgnored(route("issue_comment", comment({ repository: repository("someone") }), config));
  });
});

await describe("installation events", async () => {
  await test("dispatches a full run for a new installation", () => {
    const payload = { action: "created", installation: account(), repositories: [{ name: "a" }] };
    assert.equal(dispatches(route("installation", payload, config)), null);
  });

  await test("dispatches each added repo", () => {
    const payload = {
      action: "added",
      installation: account(),
      repositories_added: [{ name: "a" }, { name: "b" }],
    };
    assert.deepEqual(dispatches(route("installation_repositories", payload, config)), ["a", "b"]);
  });

  await test("ignores other actions and owners", () => {
    assertIgnored(route("installation", { action: "deleted", installation: account() }, config));
    assertIgnored(
      route("installation", { action: "created", installation: account("someone") }, config),
    );
    const removed = { action: "removed", installation: account(), repositories_added: [] };
    assertIgnored(route("installation_repositories", removed, config));
    const elsewhere = {
      action: "added",
      installation: account("someone"),
      repositories_added: [{ name: "a" }],
    };
    assertIgnored(route("installation_repositories", elsewhere, config));
  });
});

await test("ignores unhandled events", () => {
  assertIgnored(route("ping", { zen: "hi" }, config));
});

await test("throws on a malformed payload for a handled event", () => {
  assert.throws(() => route("push", { ref: "refs/heads/main" }, config));
});
