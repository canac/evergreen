import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import z from "zod";
import worker from "../src/index.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  APP_CLIENT_ID: "Iv23client",
  OWNER: "canac",
  BOT_USER_ID: 360395640,
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
  GITHUB_WEBHOOK_SECRET: "secret",
};
const repository = { name: "budgeteer", owner: { login: "canac" }, default_branch: "main" };

const dispatchedInputs = async (event: string, payload: object) => {
  const dispatched: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/dispatches")) {
      dispatched.push(z.object({ inputs: z.unknown() }).parse(await request.json()).inputs);
    }
    return Response.json({ id: 1, token: "token", html_url: "https://github.com/run" });
  };
  try {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", env.GITHUB_WEBHOOK_SECRET).update(body).digest("hex");
    const response = await worker.fetch(
      new Request("https://worker.test", {
        method: "POST",
        body,
        headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": `sha256=${signature}` },
      }),
      env,
    );
    assert.equal(response.status, 202);
  } finally {
    globalThis.fetch = realFetch;
  }
  return dispatched;
};

await test("an update command passes its comment ID to the workflow", async () => {
  const inputs = await dispatchedInputs("issue_comment", {
    action: "created",
    repository,
    issue: { pull_request: {}, user: { id: env.BOT_USER_ID } },
    comment: { id: 7, body: "evergreen update", author_association: "OWNER" },
  });
  assert.deepEqual(inputs, [{ repo: "budgeteer", comment: "7" }]);
});

await test("a push sends no comment ID", async () => {
  const inputs = await dispatchedInputs("push", {
    ref: "refs/heads/main",
    deleted: false,
    repository,
  });
  assert.deepEqual(inputs, [{ repo: "budgeteer" }]);
});
