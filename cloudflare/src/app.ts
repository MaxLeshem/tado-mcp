/** Request routing. Runs inside the single Durable Object, so all state access is serialized. */
import { handleMcp } from "./mcp";
import { OAuthServer, MIN_PASSWORD_LENGTH, clientIp } from "./oauth";
import { errorPage, homePage, setupDone, setupPage, setupWaiting } from "./pages";
import { DEFAULT_LIMITS, HeatingService, type Limits } from "./service";
import { randomToken, type Store } from "./store";
import { TadoClient, TadoError } from "./tado";

export interface AppEnv {
  TADO_MCP_PASSWORD?: string;
  TADO_MIN_TEMP?: string;
  TADO_MAX_TEMP?: string;
  TADO_MAX_DURATION_MINUTES?: string;
}

const SETUP_TTL = 15 * 60 * 1000;

export function limitsFromEnv(env: AppEnv): Limits {
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);
  const limits = {
    ...DEFAULT_LIMITS,
    minTemp: num(env.TADO_MIN_TEMP, DEFAULT_LIMITS.minTemp),
    maxTemp: num(env.TADO_MAX_TEMP, DEFAULT_LIMITS.maxTemp),
    maxDurationMinutes: num(env.TADO_MAX_DURATION_MINUTES, DEFAULT_LIMITS.maxDurationMinutes),
  };
  if (!(5 <= limits.minTemp && limits.minTemp <= limits.maxTemp && limits.maxTemp <= 25)) {
    return { ...limits, minTemp: DEFAULT_LIMITS.minTemp, maxTemp: DEFAULT_LIMITS.maxTemp };
  }
  return limits;
}

export class App {
  readonly tado: TadoClient;
  readonly service: HeatingService;
  readonly oauth: OAuthServer;
  private readonly passwordSet: boolean;

  constructor(private store: Store, env: AppEnv, fetcher?: typeof fetch, now?: () => number) {
    const password = env.TADO_MCP_PASSWORD ?? "";
    this.passwordSet = password.length >= MIN_PASSWORD_LENGTH;
    this.tado = new TadoClient(store, fetcher, now);
    this.service = new HeatingService(store, this.tado, limitsFromEnv(env), now);
    this.oauth = new OAuthServer(store, password, now);
    this.now = now ?? (() => Date.now());
  }

  private now: () => number;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    if (path === "/mcp") {
      if (!this.passwordSet) return errorPage("Not configured", "Set the TADO_MCP_PASSWORD secret first.", 503);
      if (!(await this.oauth.verify(request))) return this.oauth.unauthorized(origin);
      return handleMcp(request, this.service);
    }
    if (path.startsWith("/.well-known/oauth-protected-resource")) return this.oauth.protectedResource(origin);
    if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
      return this.oauth.authorizationServer(origin);
    }
    if (path === "/register" && method === "POST") return this.oauth.register(request);
    if (path === "/authorize" && method === "GET") {
      if (!this.passwordSet) return errorPage("Not configured", "Set the TADO_MCP_PASSWORD secret first.", 503);
      return this.oauth.authorize(request);
    }
    if (path === "/consent" && method === "POST") return this.oauth.consent(request);
    if (path === "/token" && method === "POST") return this.oauth.token(request);
    if (path === "/revoke" && method === "POST") return this.oauth.revoke(request);
    if (path === "/setup" && method === "GET") return setupPage(await this.tado.isLinked());
    if (path === "/setup" && method === "POST") return this.setup(request, origin);
    if (path === "/setup/status" && method === "GET") return this.setupStatus(url, origin);
    if (path === "/health") {
      return Response.json({ ok: true, password_set: this.passwordSet, tado_linked: await this.tado.isLinked() });
    }
    if (path === "/" && method === "GET") return homePage(origin, await this.tado.isLinked(), this.passwordSet);
    return new Response("Not found", { status: 404 });
  }

  private async setup(request: Request, origin: string): Promise<Response> {
    const form = await request.formData();
    const result = await this.oauth.checkPassword(String(form.get("password") ?? ""), clientIp(request));
    const linked = await this.tado.isLinked();
    if (result !== "ok") {
      return setupPage(linked, result === "locked"
        ? (this.passwordSet ? "Too many wrong passwords. Try again later." : "Set the TADO_MCP_PASSWORD secret (at least 12 characters) first.")
        : "Wrong password.");
    }
    if (form.get("action") === "disconnect") {
      await this.oauth.disconnectAll();
      return setupPage(linked, "All Claude connections were removed. Reconnect from Claude's connector settings.");
    }
    try {
      await this.tado.startLogin();
    } catch (e) {
      return errorPage("Couldn't reach tado", (e as Error).message, 502);
    }
    const id = randomToken(24);
    await this.store.put(`setup:${id}`, this.now() + SETUP_TTL);
    return Response.redirect(`${origin}/setup/status?id=${id}`, 303);
  }

  private async setupStatus(url: URL, origin: string): Promise<Response> {
    const id = url.searchParams.get("id") ?? "";
    const expires = await this.store.get<number>(`setup:${id}`);
    if (!expires || expires < this.now()) {
      return errorPage("Link expired", "Start again from the /setup page.", 400);
    }
    let login;
    try {
      login = await this.tado.pollLogin();
    } catch (e) {
      return errorPage("Couldn't reach tado", (e as Error).message, 502);
    }
    if (!login) return errorPage("Nothing to do", "Start again from the /setup page.", 400);
    if (login.state === "failed") return errorPage("Linking failed", login.error ?? "Try again from /setup.", 400);
    if (login.state === "done") {
      await this.store.delete(`setup:${id}`);
      let zones: string[] = [];
      try {
        zones = (await this.service.listZones()).zones.map((z) => z.name);
      } catch (e) {
        if (!(e instanceof TadoError)) throw e;
      }
      return setupDone(origin, zones);
    }
    return setupWaiting(login.url, `${origin}/setup/status?id=${id}`);
  }
}
