// Runs `pnpm audit --fix=update`, then updates parents of what it can't fix, such as a parent pinning the vulnerable version.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import z from "zod";
import { type Advisory, auditSchema, whySchema } from "./schemas.ts";

const tmp = process.env.RUNNER_TEMP;
const workspace = "pnpm-workspace.yaml";
const lockfile = "pnpm-lock.yaml";
const files = ["package.json", lockfile, workspace];

const pnpm = (args: string[]) => {
  const { status, stdout, stderr } = spawnSync("pnpm", args, {
    // Color codes would break parsing pnpm's output.
    env: { ...process.env, FORCE_COLOR: "0" },
    encoding: "utf-8",
    maxBuffer: 1 << 28,
  });
  return { status, stdout, output: stdout + stderr };
};

const getConfig = (key: string): unknown =>
  JSON.parse(pnpm(["config", "get", key, "--json"]).stdout);
const setConfig = (key: string, value: unknown) => {
  const { status, output } = pnpm([
    "config",
    "set",
    "--location",
    "project",
    key,
    JSON.stringify(value),
    "--json",
  ]);
  if (status !== 0) {
    throw new Error(`pnpm config set ${key} failed: ${output}`);
  }
};

if (getConfig("minimumReleaseAge") === null) {
  setConfig("minimumReleaseAge", 1440);
}
setConfig("minimumReleaseAgeExcludePrune", true);
const hasReleaseAge = getConfig("minimumReleaseAge") !== 0;

const audit = () => {
  const report = auditSchema.parse(JSON.parse(pnpm(["audit", "--json"]).stdout));
  if ("error" in report) {
    throw new Error(`pnpm audit failed: ${report.error.message}`);
  }
  return report;
};
type Report = ReturnType<typeof audit>;

const readLockfile = () => (existsSync(lockfile) ? readFileSync(lockfile, "utf-8") : null);
const why = (...names: string[]) =>
  whySchema.parse(JSON.parse(pnpm(["why", ...names, "--json"]).stdout));
const installedCache = new Map<string, Map<string, Set<string>>>();
const installed = (names: string[]) => {
  const key = `${names.join(",")}\n${readLockfile()}`;
  let versions = installedCache.get(key);
  if (!versions) {
    versions = new Map(names.map((name) => [name, new Set()]));
    for (const pkg of why(...names)) {
      versions.get(pkg.name)?.add(pkg.version);
    }
    installedCache.set(key, versions);
  }
  return versions;
};
const versionsOf = (versions: Map<string, Set<string>>, name: string) =>
  versions.get(name) ?? new Set<string>();

// Retries with the versions minimumReleaseAge blocked added to minimumReleaseAgeExclude, as audit --fix does for its picks.
const pnpmExcludingBlocked = (args: string[]) => {
  const excluded = new Set<string>();
  for (;;) {
    const result = pnpm(args);
    console.log(result.output);
    const ageErrors = [
      "ERR_PNPM_NO_MATURE_MATCHING_VERSION",
      "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION",
    ];
    if (!ageErrors.some((code) => result.output.includes(code))) {
      return result.status;
    }
    const blocked = [...result.output.matchAll(/^\s*(?<spec>\S+@\S+) was published at /gm)]
      .map((match) => match.groups?.spec ?? "")
      .filter((spec) => !excluded.has(spec));
    if (blocked.length === 0) {
      return result.status;
    }
    for (const spec of blocked) {
      excluded.add(spec);
    }
    const existing =
      z.array(z.string()).nullable().parse(getConfig("minimumReleaseAgeExclude")) ?? [];
    setConfig("minimumReleaseAgeExclude", [...existing, ...blocked]);
  }
};

const snapshot = () => files.map((file) => (existsSync(file) ? readFileSync(file, "utf-8") : null));
const restore = (saved: (string | null)[]) => {
  files.forEach((file, index) => {
    const content = saved[index];
    if (content === null || content === undefined) {
      rmSync(file, { force: true });
    } else {
      writeFileSync(file, content);
    }
  });
};

// Versions of each ancestor on the paths to the vulnerable copies, and the ancestor names grouped by distance.
const vulnerablePaths = (name: string, versions: Set<string>) => {
  const onPath = new Map<string, Set<string>>();
  const levels: string[][] = [];
  let nodes = why(name).filter((pkg) => versions.has(pkg.version));
  while (nodes.length > 0) {
    const parents = nodes
      .flatMap((node) => node.dependents ?? [])
      .filter((dependent) => !dependent.depField);
    const level = [...new Set(parents.map((parent) => parent.name))].filter(
      (parent) => !onPath.has(parent),
    );
    if (level.length > 0) {
      levels.push(level);
    }
    for (const parent of parents) {
      onPath.set(parent.name, versionsOf(onPath, parent.name).add(parent.version));
    }
    nodes = parents;
  }
  return { onPath, levels };
};

const before = audit();
const beforeNames = [
  ...new Set(Object.values(before.advisories).map((advisory) => advisory.module_name)),
];
const installedBefore =
  beforeNames.length > 0 ? installed(beforeNames) : new Map<string, Set<string>>();
writeFileSync(`${tmp}/before.json`, JSON.stringify(before));
writeFileSync(
  `${tmp}/installed-before.json`,
  JSON.stringify([...installedBefore].map(([name, versions]) => [name, [...versions]])),
);

const startFiles = snapshot();
const startLockfile = readLockfile();
pnpmExcludingBlocked(["audit", "--fix=update"]);
// audit --fix installs, but the rest only needs the lockfile, and `pnpm why` would read a stale node_modules.
rmSync("node_modules", { recursive: true, force: true });

const advisoryIds = (audited: Report) =>
  new Set(Object.values(audited.advisories).map((advisory) => advisory.id));
let report = readLockfile() === startLockfile ? before : audit();
// audit --fix rewrites the ranges of direct dependencies it touches even when it fixes nothing.
if (advisoryIds(before).isSubsetOf(advisoryIds(report))) {
  restore(startFiles);
  report = before;
}

const manifest = z
  .record(z.string(), z.unknown())
  .parse(JSON.parse(readFileSync("package.json", "utf-8")));
const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const direct = new Set(
  fields.flatMap((field) =>
    Object.keys(z.record(z.string(), z.string()).optional().parse(manifest[field]) ?? {}),
  ),
);
const major = (version: string) => version.split(".")[0];

const updatedParents = new Map<string, string[]>();
let advisories: Advisory[] = Object.values(report.advisories);
const fixable = [
  ...new Set(
    advisories
      .filter((advisory) => advisory.patched_versions)
      .map((advisory) => advisory.module_name),
  ),
];

for (const name of fixable) {
  const own = () => advisories.filter((advisory) => advisory.module_name === name);
  if (own().length === 0) {
    continue;
  }
  const paths = () =>
    vulnerablePaths(
      name,
      new Set(own().flatMap((advisory) => advisory.findings.map((finding) => finding.version))),
    );
  let { onPath, levels } = paths();
  const rejected = new Set<string>();

  /**
   * Updates `names` and keeps the result only if it fixes one of `name`'s advisories without adding any, moving a copy
   * that isn't on a vulnerable path, or giving a package missing from package.json a new major. With `ignoreAge`, takes
   * the newest versions and excludes the ones too new for minimumReleaseAge.
   */
  const tryUpdate = (names: string[], ignoreAge: boolean) => {
    const saved = snapshot();
    const previous = installed(names);
    const offPath = [...previous].map(
      ([dependency, versions]) =>
        [dependency, versions.difference(versionsOf(onPath, dependency))] as const,
    );
    const age = ignoreAge ? ["--config.minimum-release-age=0"] : [];
    let status = pnpmExcludingBlocked(["update", ...names, "--lockfile-only", ...age]);
    if (status === 0 && ignoreAge) {
      status = pnpmExcludingBlocked(["install", "--lockfile-only"]);
    }
    const result = readLockfile();
    const key = `${names.join(",")}\n${result}`;
    let next: Report | null = null;
    // An unchanged lockfile, or one this update was already rejected with, can't fix anything.
    if (status === 0 && result !== saved[1] && !rejected.has(key)) {
      const now = installed([...names, name]);
      const offPathKept = offPath.every(([dependency, versions]) =>
        versions.isSubsetOf(versionsOf(now, dependency)),
      );
      // Peers like webpack's `^4 || ^5` would let it jump a major, which only a range the user wrote may allow.
      const majorsKept = names
        .filter((dependency) => !direct.has(dependency))
        .every((dependency) =>
          [...versionsOf(now, dependency)].every((version) =>
            [...versionsOf(previous, dependency)].some((old) => major(old) === major(version)),
          ),
        );
      // The audit keeps reporting an advisory while any version it found is still installed.
      const mayFix = own().some(
        (advisory) =>
          !advisory.findings.some((finding) => versionsOf(now, name).has(finding.version)),
      );
      try {
        if (offPathKept && majorsKept && mayFix) {
          next = audit();
        }
      } catch (error) {
        // Rejects the update so a flaky audit can't leave it unchecked in the tree.
        console.error(error instanceof Error ? error.message : error);
      }
    }
    const nextAdvisories = next ? Object.values(next.advisories) : [];
    const ids = new Set(nextAdvisories.map((advisory) => advisory.id));
    if (
      next &&
      ids.isSubsetOf(new Set(advisories.map((advisory) => advisory.id))) &&
      own().some((advisory) => !ids.has(advisory.id))
    ) {
      report = next;
      advisories = nextAdvisories;
      return true;
    }
    rejected.add(key);
    restore(saved);
    return false;
  };

  for (let distance = 0; distance < levels.length && own().length > 0; distance++) {
    const level = levels[distance] ?? [];
    const sets = distance ? [level, levels.slice(0, distance + 1).flat()] : [level];
    // An age-limited update quietly picks old versions, so fall back to the newest ones with exclusions.
    const fixed = sets.find(
      (names) => tryUpdate(names, false) || (hasReleaseAge && tryUpdate(names, true)),
    );
    if (fixed) {
      console.log(`Updated ${fixed.join(", ")} to fix ${name}`);
      updatedParents.set(name, [...new Set([...(updatedParents.get(name) ?? []), ...fixed])]);
      ({ onPath, levels } = paths());
    }
  }
}

writeFileSync(`${tmp}/updated-parents.json`, JSON.stringify(Object.fromEntries(updatedParents)));
writeFileSync(`${tmp}/after.json`, JSON.stringify(report));
