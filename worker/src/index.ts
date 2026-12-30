import { ZodError } from "zod";
import type { Env } from "./env.ts";
import { createClient } from "./github.ts";
import { route } from "./route.ts";
import { verifySignature } from "./signature.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const body = await request.arrayBuffer();
    const signature = request.headers.get("X-Hub-Signature-256");
    if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, signature))) {
      return new Response("Bad signature", { status: 401 });
    }

    const event = request.headers.get("X-GitHub-Event") ?? "";
    const delivery = request.headers.get("X-GitHub-Delivery");
    let action;
    try {
      action = route(event, JSON.parse(new TextDecoder().decode(body)), env);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError) {
        console.error(`Delivery ${delivery}: malformed ${event} payload`, error.message);
        return new Response("Malformed payload", { status: 400 });
      }
      throw error;
    }
    if (action.type === "ignore") {
      return new Response(`Ignored: ${action.reason}`, { status: 202 });
    }

    let client;
    let failure: unknown = null;
    try {
      client = await createClient(env);
      const { dispatch } = client;
      await Promise.all(
        (action.repos ?? [null]).map(async (repo) => {
          const url = await dispatch(repo, action.comment?.id);
          console.log(`Delivery ${delivery}: dispatched ${repo ?? "all repos"}`, url ?? "");
        }),
      );
    } catch (error) {
      failure = error;
    }
    if (client && action.comment) {
      const { repo, id } = action.comment;
      await client.react(repo, id, failure ? "confused" : "eyes").catch((error: unknown) => {
        console.error(`Delivery ${delivery}: reaction failed`, error);
      });
    }
    if (failure) {
      console.error(`Delivery ${delivery}: dispatch failed`, failure);
      return new Response("Dispatch failed", { status: 502 });
    }
    return new Response("Dispatched", { status: 202 });
  },
};
