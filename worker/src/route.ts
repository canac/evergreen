import z from "zod";
import type { Env } from "./env.ts";

export type Action =
  | { type: "ignore"; reason: string }
  /** `repos: null` means a full run over every repo. */
  | { type: "dispatch"; repos: string[] | null; comment?: { repo: string; id: number } };

type Config = Pick<Env, "OWNER" | "BOT_SLUG" | "BOT_USER_ID">;

const owner = z.object({ login: z.string() });
const repository = z.object({ name: z.string(), owner });
const repoList = z.array(z.object({ name: z.string() }));

const pushSchema = z.object({
  ref: z.string(),
  deleted: z.boolean(),
  repository: repository.extend({ default_branch: z.string() }),
  commits: z
    .array(
      z.object({
        added: z.array(z.string()),
        modified: z.array(z.string()),
        removed: z.array(z.string()),
      }),
    )
    .default([]),
});

const dependabotAlertSchema = z.object({
  action: z.string(),
  repository,
  alert: z.object({ dependency: z.object({ package: z.object({ ecosystem: z.string() }) }) }),
});

const issueCommentSchema = z.object({
  action: z.string(),
  repository,
  issue: z.object({
    pull_request: z.object({}).nullish(),
    user: z.object({ id: z.number() }),
  }),
  comment: z.object({ id: z.number(), body: z.string(), author_association: z.string() }),
});

const installationSchema = z.object({
  action: z.string(),
  installation: z.object({ account: owner }),
  repositories: repoList.default([]),
});

const installationRepositoriesSchema = z.object({
  action: z.string(),
  installation: z.object({ account: owner }),
  repositories_added: repoList,
});

const watchedFiles = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const alertActions = new Set(["created", "reopened", "reintroduced", "withdrawn"]);
const trustedAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const ignore = (reason: string): Action => ({ type: "ignore", reason });
const dispatch = (repos: string[] | null): Action => ({ type: "dispatch", repos });

/** Decides what a webhook delivery should do. Throws a ZodError when a handled event's payload is malformed. */
export const route = (event: string, payload: unknown, config: Config): Action => {
  const otherOwner = (login: string) => login !== config.OWNER;

  switch (event) {
    case "push": {
      const push = pushSchema.parse(payload);
      if (otherOwner(push.repository.owner.login)) {
        return ignore("other owner");
      }
      if (push.deleted || push.ref !== `refs/heads/${push.repository.default_branch}`) {
        return ignore("not a push to the default branch");
      }
      // GitHub can send an empty list when the push is too big to describe.
      const touched =
        push.commits.length === 0 ||
        push.commits.some((commit) =>
          [...commit.added, ...commit.modified, ...commit.removed].some((file) =>
            watchedFiles.has(file),
          ),
        );
      return touched ? dispatch([push.repository.name]) : ignore("no dependency files changed");
    }

    case "dependabot_alert": {
      const alert = dependabotAlertSchema.parse(payload);
      if (otherOwner(alert.repository.owner.login)) {
        return ignore("other owner");
      }
      if (!alertActions.has(alert.action)) {
        return ignore(`alert ${alert.action}`);
      }
      if (alert.alert.dependency.package.ecosystem !== "npm") {
        return ignore("not an npm alert");
      }
      return dispatch([alert.repository.name]);
    }

    case "issue_comment": {
      const { action, repository: repo, issue, comment } = issueCommentSchema.parse(payload);
      if (otherOwner(repo.owner.login)) {
        return ignore("other owner");
      }
      const command = `@${config.BOT_SLUG} update`;
      if (
        action !== "created" ||
        !issue.pull_request ||
        issue.user.id !== config.BOT_USER_ID ||
        !trustedAssociations.has(comment.author_association) ||
        !comment.body.split(/\r?\n/).some((line) => line.trim() === command)
      ) {
        return ignore("not an update command on an Evergreen PR");
      }
      return { type: "dispatch", repos: [repo.name], comment: { repo: repo.name, id: comment.id } };
    }

    case "installation": {
      const installation = installationSchema.parse(payload);
      if (otherOwner(installation.installation.account.login)) {
        return ignore("other owner");
      }
      // A new install can bring every repo, so one full run beats a run per repo.
      return installation.action === "created" ? dispatch(null) : ignore(installation.action);
    }

    case "installation_repositories": {
      const added = installationRepositoriesSchema.parse(payload);
      if (otherOwner(added.installation.account.login)) {
        return ignore("other owner");
      }
      if (added.action !== "added" || added.repositories_added.length === 0) {
        return ignore("no repos added");
      }
      return dispatch(added.repositories_added.map((repo) => repo.name));
    }

    default:
      return ignore(`unhandled event ${event}`);
  }
};
