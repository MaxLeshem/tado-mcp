/**
 * Cloudflare Worker entry. Every request is forwarded to one Durable Object ("home"),
 * which holds all state: Claude's OAuth connections, the tado refresh token (rotated
 * on every refresh), and cached readings. One instance means token refreshes can't race.
 */
import { DurableObject } from "cloudflare:workers";
import { App, type AppEnv } from "./app";

interface Env extends AppEnv {
  HOME: DurableObjectNamespace<TadoHome>;
}

export class TadoHome extends DurableObject<Env> {
  private app: App;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.app = new App(ctx.storage, env);
  }

  async fetch(request: Request): Promise<Response> {
    return this.app.fetch(request);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.HOME.get(env.HOME.idFromName("home"));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
