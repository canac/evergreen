import z from "zod";
import type { Env } from "./env.ts";

const encoder = new TextEncoder();

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** Returns the DER bytes of a PKCS#8 PEM key (`BEGIN PRIVATE KEY`), the only private key format Web Crypto imports. */
export const pkcs8FromPem = (pem: string) => {
  const body = /-----BEGIN PRIVATE KEY-----(?<body>[^-]+)-----END PRIVATE KEY-----/.exec(pem)
    ?.groups?.body;
  if (!body) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY must be PKCS#8. Convert GitHub's key with `openssl pkcs8 -topk8 -nocrypt`.",
    );
  }
  return Uint8Array.from(atob(body.replaceAll(/\s/g, "")), (char) => char.codePointAt(0) ?? 0);
};

/** Signs a 9-minute App JWT, backdated a minute for clock drift. */
export const appJwt = async (clientId: string, privateKey: string, now = Date.now()) => {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8FromPem(privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const seconds = Math.floor(now / 1000);
  const encode = (value: object) => base64url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60,
    exp: seconds + 540,
    iss: clientId,
  })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
};

const github = async (path: string, token: string, method = "GET", body?: unknown) => {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "evergreen-webhook",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${method} ${path} failed with ${response.status}: ${await response.text()}`);
  }
  if (response.status === 204) {
    return null;
  }
  const data: unknown = await response.json();
  return data;
};

const HOME = "evergreen";

/** The GitHub calls the Worker makes, signed in as the App. */
export const createClient = async (env: Env) => {
  const jwt = await appJwt(env.APP_CLIENT_ID, env.GITHUB_APP_PRIVATE_KEY);
  const installation = z
    .object({ id: z.number() })
    .parse(await github(`/repos/${env.OWNER}/${HOME}/installation`, jwt));
  const token = async (repo: string, permissions: Record<string, string>) =>
    z.object({ token: z.string() }).parse(
      await github(`/app/installations/${installation.id}/access_tokens`, jwt, "POST", {
        repositories: [repo],
        permissions,
      }),
    ).token;

  let actionsToken: Promise<string> | undefined;

  return {
    /**
     * Starts evergreen.yml for one repo, or for every repo when `repo` is null. The run reacts to `commentId` when it
     * finishes. Returns the run's URL.
     */
    dispatch: async (repo: string | null, commentId?: number) => {
      const result = await github(
        `/repos/${env.OWNER}/${HOME}/actions/workflows/evergreen.yml/dispatches`,
        await (actionsToken ??= token(HOME, { actions: "write" })),
        "POST",
        {
          ref: "main",
          inputs: {
            ...(repo === null ? {} : { repo }),
            ...(commentId === undefined ? {} : { comment: String(commentId) }),
          },
          return_run_details: true,
        },
      );
      return z.object({ html_url: z.string() }).nullable().catch(null).parse(result)?.html_url;
    },
    react: async (repo: string, commentId: number, content: "eyes" | "confused") => {
      await github(
        `/repos/${env.OWNER}/${repo}/issues/comments/${commentId}/reactions`,
        await token(repo, { pull_requests: "write" }),
        "POST",
        { content },
      );
    },
  };
};
