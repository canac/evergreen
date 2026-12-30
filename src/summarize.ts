import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import z from "zod";
import { type Advisory, auditSchema, whySchema } from "./schemas.ts";

type Installed = Map<string, Set<string>>;

interface SummaryInput {
  before: Record<string, Advisory>;
  after: Record<string, Advisory>;
  installedBefore: Installed;
  installedAfter: Installed;
  updatedParents: Record<string, string[]>;
}

/** Returns the advisories from `pnpm audit --json` output, keyed by id. Throws if the audit failed. */
export const parseAudit = (json: string, label: string) => {
  const audit = auditSchema.parse(JSON.parse(json));
  if ("error" in audit) {
    throw new Error(`pnpm audit failed (${label}): ${audit.error.message}`);
  }
  return audit.advisories;
};

const group = (pairs: [string, string][]) => {
  const map: Installed = new Map();
  for (const [name, version] of pairs) {
    map.set(name, (map.get(name) ?? new Set()).add(version));
  }
  return map;
};

const major = (version: string) => version.split(".")[0];
const byVersion = new Intl.Collator("en", { numeric: true }).compare;
const order = ["critical", "high", "moderate", "low", "info"];
const bySeverity = (first: Advisory, second: Advisory) =>
  order.indexOf(first.severity) - order.indexOf(second.severity);
const list = (advisories: Advisory[], detail: (advisory: Advisory) => string = () => "") => {
  const packages = Map.groupBy(advisories.toSorted(bySeverity), (advisory) => advisory.module_name);
  if (packages.size === 0) {
    return "None";
  }
  return [...packages]
    .map(([name, items]) => {
      const count = `${items.length} ${items.length === 1 ? "advisory" : "advisories"}`;
      const summary = `${name} (${items[0]?.severity}, ${count})`;
      const lines = items
        .map(
          (advisory) =>
            `- [${advisory.title}](${advisory.url}) (${advisory.severity}${detail(advisory)})`,
        )
        .join("\n");
      return `<details>\n<summary>${summary}</summary>\n\n${lines}\n\n</details>`;
    })
    .join("\n");
};
const whyRemaining = (advisory: Advisory) =>
  advisory.patched_versions
    ? `, patched in \`${advisory.patched_versions}\``
    : ", no patch released";

/**
 * Builds the PR title, commit message and body. `before` and `after` are advisories keyed by id, `installedBefore` and
 * `installedAfter` map package names to Sets of installed versions, and `updatedParents` maps a package name to the
 * parents updated to fix it.
 */
export const summarize = ({
  before,
  after,
  installedBefore,
  installedAfter,
  updatedParents,
}: SummaryInput) => {
  const resolved = Object.values(before).filter((advisory) => !(advisory.id in after));
  const vulnerable = group(
    resolved.flatMap((advisory) =>
      advisory.findings.map((finding): [string, string] => [advisory.module_name, finding.version]),
    ),
  );

  const bumps = [...vulnerable].flatMap(([name, versions]) => {
    const now = installedAfter.get(name) ?? new Set();
    const removed = [...versions.difference(now)].toSorted(byVersion);
    if (removed.length === 0) {
      return [];
    }
    // Empty when the fix deduped onto a version that was already installed.
    const added = [...now.difference(installedBefore.get(name) ?? new Set())].toSorted(byVersion);
    const sameMajor = (candidates: string[]) =>
      candidates.filter((version) => removed.some((old) => major(old) === major(version)));
    // Other added majors come from unrelated dependents, so only show them when nothing matches.
    let to = sameMajor(added);
    if (to.length === 0) {
      to = added;
    }
    if (to.length === 0) {
      to = sameMajor([...now].toSorted(byVersion));
    }
    const parents = Object.hasOwn(updatedParents, name) ? updatedParents[name] : undefined;
    const via = parents ? ` by updating ${parents.join(", ")}` : "";
    const line =
      to.length > 0
        ? `Bump ${name} from ${removed.join(", ")} to ${to.join(", ")}${via}`
        : `Remove ${name} ${removed.join(", ")}${via}`;
    return [{ name, line }];
  });

  const [firstBump] = bumps;
  const title = firstBump
    ? bumps.length === 1
      ? `Upgrade vulnerable ${firstBump.name} dependency`
      : `Upgrade ${bumps.length} vulnerable dependencies`
    : "Set up Evergreen";
  const message = `${title}\n\n${bumps.map((bump) => bump.line).join("\n")}`.trimEnd();

  const remaining = Object.values(after);
  const remainingSection =
    remaining.length > 0 ? `\n## Remaining\n\n${list(remaining, whyRemaining)}\n` : "";
  const instructions = "\n## Instructions\n\nComment `evergreen update` to update this PR.\n";
  return {
    title,
    message,
    body: `## Resolved\n\n${list(resolved)}\n${remainingSection}${instructions}`,
  };
};

const fromJson = (json: string): Installed =>
  new Map(
    z
      .array(z.tuple([z.string(), z.array(z.string())]))
      .parse(JSON.parse(json))
      .map(([name, versions]) => [name, new Set(versions)]),
  );

if (import.meta.main) {
  const tmp = process.env.RUNNER_TEMP;
  const readAdvisories = (label: string) =>
    parseAudit(readFileSync(`${tmp}/${label}.json`, "utf-8"), label);
  const installedVersions = (names: string[]) => {
    if (names.length === 0) {
      return group([]);
    }
    const output = execFileSync("pnpm", ["why", ...names, "--json"], {
      encoding: "utf-8",
      maxBuffer: 1 << 28,
    });
    return group(whySchema.parse(JSON.parse(output)).map((pkg) => [pkg.name, pkg.version]));
  };

  const before = readAdvisories("before");
  const names = [...new Set(Object.values(before).map((advisory) => advisory.module_name))];
  const { title, message, body } = summarize({
    before,
    after: readAdvisories("after"),
    installedBefore: fromJson(readFileSync(`${tmp}/installed-before.json`, "utf-8")),
    installedAfter: installedVersions(names),
    updatedParents: z
      .record(z.string(), z.array(z.string()))
      .parse(JSON.parse(readFileSync(`${tmp}/updated-parents.json`, "utf-8"))),
  });
  writeFileSync(`${tmp}/body.md`, body);
  appendFileSync(
    process.env.GITHUB_OUTPUT ?? "",
    `title=${title}\ncommit-message<<MSG\n${message}\nMSG\n`,
  );
}
