/** Bindings from wrangler.jsonc vars and `wrangler secret put`. */
export interface Env {
  APP_CLIENT_ID: string;
  OWNER: string;
  BOT_SLUG: string;
  BOT_USER_ID: number;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
}
