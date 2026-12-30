import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import z from "zod";
import { whySchema } from "../src/schemas.ts";
import { parseAudit, summarize } from "../src/summarize.ts";

const root = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "evergreen-"));

const capture = (pattern: RegExp, text: string) => {
  const match = pattern.exec(text)?.[1];
  assert.ok(match !== undefined, `${pattern} not found in:\n${text}`);
  return match;
};

const runEvergreen = (fixture: string, workspace?: string) => {
  const dir = mkdtempSync(join(scratch, `${fixture}-`));
  const temp = mkdtempSync(join(scratch, "runner-"));
  cpSync(join(import.meta.dirname, "fixtures", fixture), dir, { recursive: true });
  // Newer pnpm audits fix more on their own, so fixtures run the pinned pnpm, not the one on PATH.
  const manifest = join(dir, "package.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(manifest, "utf-8"))),
      devEngines: z
        .object({ devEngines: z.unknown() })
        .parse(JSON.parse(readFileSync(join(root, "package.json"), "utf-8"))).devEngines,
    }),
  );
  if (workspace) {
    writeFileSync(join(dir, "pnpm-workspace.yaml"), workspace);
  }
  const env = {
    ...process.env,
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(temp, "output"),
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    // node --test sets this in a terminal but not in a pipe, so set it always to keep runs alike.
    FORCE_COLOR: "1",
  };
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, {
      cwd: dir,
      env,
      encoding: "utf-8",
      maxBuffer: 1 << 28,
    });
    if (result.status !== 0) {
      throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`);
    }
    return result.stdout;
  };

  run("node", [join(root, "src", "fix.ts")]);
  run("node", [join(root, "src", "summarize.ts")]);

  const output = readFileSync(env.GITHUB_OUTPUT, "utf-8");
  return {
    run,
    installed: (name: string) =>
      whySchema.parse(JSON.parse(run("pnpm", ["why", name, "--json"]))).map((pkg) => pkg.version),
    config: (key: string): unknown => JSON.parse(run("pnpm", ["config", "get", key, "--json"])),
    title: capture(/^title=(?<title>.*)$/m, output),
    message: capture(/^commit-message<<MSG\n(?<message>[\s\S]*?)\nMSG$/m, output),
    body: readFileSync(join(temp, "body.md"), "utf-8"),
  };
};

type Result = ReturnType<typeof runEvergreen>;

const minutesSince = (date: string) => Math.ceil((Date.now() - Date.parse(date)) / 60_000);

const remainingSection = (body: string) => body.split("## Remaining")[1] ?? "";

await describe("direct dependencies", async () => {
  let result: Result;
  before(() => {
    result = runEvergreen("direct");
  });

  await test("one upgrade fixes several advisories", () => {
    assert.match(result.message, /^Bump lodash from 4\.17\.15 to \S+$/m);
    const count = capture(/lodash \(\w+, (?<count>\d+) advisories\)/, result.body);
    assert.ok(Number(count) > 1);
    assert.doesNotMatch(remainingSection(result.body), /lodash/);
  });

  await test("an advisory with no patch stays in Remaining", () => {
    assert.match(remainingSection(result.body), /<summary>ip \(.*\n\n- .*no patch released/);
    assert.doesNotMatch(result.message, /\bip\b/);
  });

  await test("an explicit minimumReleaseAge is kept and prune is turned on", () => {
    assert.equal(result.config("minimumReleaseAge"), 0);
    assert.equal(result.config("minimumReleaseAgeExcludePrune"), true);
  });

  await test("the bump lists only the versions that changed", () => {
    assert.match(result.message, /^Bump minimist from 1\.2\.5 to 1\.2\.\d+$/m);
    assert.ok(result.installed("minimist").includes("0.2.4"));
  });
});

await describe("a parent pinning the vulnerable version", async () => {
  let result: Result;
  before(() => {
    // Keeps the cutoff before every fix was published, however much time has passed.
    result = runEvergreen("parent", `minimumReleaseAge: ${minutesSince("2020-01-01")}\n`);
  });

  await test("updating the parent fixes the child", () => {
    assert.match(result.message, /^Bump minimist from 0\.0\.8 to \S+ by updating mkdirp$/m);
    assert.doesNotMatch(remainingSection(result.body), /minimist/);
  });

  await test("minimumReleaseAge gets only the exclusions the lockfile needs", () => {
    // fix.ts adds single versions, unlike the `a || b` ranges `pnpm audit --fix` adds.
    const excluded = z
      .array(z.string())
      .parse(result.config("minimumReleaseAgeExclude"))
      .filter((spec) => !spec.includes("||"));
    assert.ok(excluded.some((spec) => spec.startsWith("mkdirp@0.5.")));
    for (const spec of excluded) {
      const at = spec.lastIndexOf("@");
      assert.ok(result.installed(spec.slice(0, at)).includes(spec.slice(at + 1)), spec);
    }
    result.run("pnpm", ["install", "--frozen-lockfile"]);
  });
});

await describe("a parent shared with another copy", async () => {
  let result: Result;
  before(() => {
    result = runEvergreen("copies");
  });

  await test("audit --fix updates only the vulnerable copy of the parent", () => {
    assert.match(result.message, /^Bump minimist from 0\.0\.8 to \S+$/m);
    assert.doesNotMatch(remainingSection(result.body), /minimist/);
    assert.ok(result.installed("mkdirp").includes("1.0.3"));
  });

  await test("an unset minimumReleaseAge becomes 1 day and prune is turned on", () => {
    assert.equal(result.config("minimumReleaseAge"), 1440);
    assert.equal(result.config("minimumReleaseAgeExcludePrune"), true);
  });
});

await test("a parent update that would move another copy is rejected", () => {
  // The cutoff postdates the lockfile but not the minimist fixes, so audit --fix can't fix it on its own.
  const result = runEvergreen("copies", `minimumReleaseAge: ${minutesSince("2020-02-01")}\n`);
  assert.doesNotMatch(result.message, /minimist/);
  assert.match(remainingSection(result.body), /minimist/);
  assert.ok(result.installed("mkdirp").includes("1.0.3"));
});

await test("a peer the user doesn't list never moves to a new major", () => {
  const result = runEvergreen("peer");
  assert.ok(result.installed("webpack").every((version) => version.startsWith("4.")));
  assert.doesNotMatch(result.message, /by updating (?:.*, )?webpack(?:,|$)/m);
});

const advisory = (id: number, name: string, version: string, severity = "high") => ({
  id,
  module_name: name,
  severity,
  title: `Bug ${id}`,
  url: `https://github.com/advisories/${id}`,
  patched_versions: ">=9.0.0",
  findings: [{ version }],
});
const versions = (entries: Record<string, string[]>) =>
  new Map(Object.entries(entries).map(([name, list]) => [name, new Set(list)]));

await test("a package that is no longer installed gets a Remove line", () => {
  const { message } = summarize({
    before: { 1: advisory(1, "left-pad", "1.0.0") },
    after: {},
    installedBefore: versions({ "left-pad": ["1.0.0"] }),
    installedAfter: versions({}),
    updatedParents: { "left-pad": ["parent"] },
  });
  assert.equal(
    message,
    "Upgrade vulnerable left-pad dependency\n\nRemove left-pad 1.0.0 by updating parent",
  );
});

await test("the bump only lists added versions in the same major", () => {
  const { message } = summarize({
    before: { 1: advisory(1, "semver", "6.3.0") },
    after: {},
    installedBefore: versions({ semver: ["6.3.0"] }),
    installedAfter: versions({ semver: ["5.7.3", "6.3.2"] }),
    updatedParents: {},
  });
  assert.match(message, /^Bump semver from 6\.3\.0 to 6\.3\.2$/m);
});

await test("the bump lists versions in numeric order", () => {
  const { message } = summarize({
    before: { 1: advisory(1, "semver", "7.5.1"), 2: advisory(2, "semver", "6.3.0") },
    after: {},
    installedBefore: versions({ semver: ["7.5.1", "6.3.0"] }),
    installedAfter: versions({ semver: ["7.10.0", "6.3.2"] }),
    updatedParents: {},
  });
  assert.match(message, /^Bump semver from 6\.3\.0, 7\.5\.1 to 6\.3\.2, 7\.10\.0$/m);
});

const title = (names: string[]) =>
  summarize({
    before: Object.fromEntries(names.map((name, index) => [index, advisory(index, name, "1.0.0")])),
    after: {},
    installedBefore: versions(Object.fromEntries(names.map((name) => [name, ["1.0.0"]]))),
    installedAfter: versions(Object.fromEntries(names.map((name) => [name, ["2.0.0"]]))),
    updatedParents: {},
  }).title;

await test("the title depends on how many packages were upgraded", () => {
  assert.equal(title([]), "Set up Evergreen");
  assert.equal(title(["a"]), "Upgrade vulnerable a dependency");
  assert.equal(title(["a", "b", "c"]), "Upgrade 3 vulnerable dependencies");
});

await test("the Remaining section is hidden when nothing remains", () => {
  const summary = (after: Record<string, ReturnType<typeof advisory>>) =>
    summarize({
      before: { 1: advisory(1, "a", "1.0.0") },
      after,
      installedBefore: versions({ a: ["1.0.0"] }),
      installedAfter: versions({ a: ["1.0.0"] }),
      updatedParents: {},
    }).body;
  assert.doesNotMatch(summary({}), /Remaining/);
  assert.match(summary({ 1: advisory(1, "a", "1.0.0") }), /## Remaining/);
});

await test("the body ends with how to update the PR", () => {
  const { body } = summarize({
    before: {},
    after: { 1: advisory(1, "a", "1.0.0") },
    installedBefore: versions({}),
    installedAfter: versions({}),
    updatedParents: {},
  });
  assert.match(body, /\n\n## Instructions\n\nComment `evergreen update` to update this PR\.\n$/);
});

await test("a failed audit throws a clear error", () => {
  assert.throws(
    () => parseAudit(JSON.stringify({ error: { message: "registry down" } }), "after"),
    { message: "pnpm audit failed (after): registry down" },
  );
});

// Awaited tests finish one by one, and a root after() hook would run before the later ones.
rmSync(scratch, { recursive: true, force: true });
