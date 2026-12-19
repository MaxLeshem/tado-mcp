import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/app";
import { MemoryStore } from "../src/store";
import { parseRateLimit, TADO_CLIENT_ID } from "../src/tado";

const BASE = "https://tado-mcp.example.workers.dev";
const PASSWORD = "correct horse battery";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const ZONES = [
  { id: 1, name: "Living Room", type: "HEATING", devices: [{}] },
  { id: 2, name: "Bathroom", type: "HEATING", devices: [{}] },
  { id: 3, name: "Bedroom", type: "HEATING", devices: [{}, {}] },
  { id: 0, name: "Hot Water", type: "HOT_WATER", devices: [] },
];
const STATE = {
  setting: { type: "HEATING", power: "ON", temperature: { celsius: 20 } },
  overlay: null,
  sensorDataPoints: { insideTemperature: { celsius: 19.4 }, humidity: { percentage: 55.1 } },
  activityDataPoints: { heatingPower: { percentage: 40 } },
  link: { state: "ONLINE" },
  nextScheduleChange: { start: "2026-12-19T06:00:00Z", setting: { power: "ON", temperature: { celsius: 21 } } },
};

/** Fake tado: login.tado.com device flow + rotating refresh tokens, and my.tado.com API. */
class FakeTado {
  calls: { method: string; path: string; body?: any }[] = [];
  approved = false;
  tokenN = 0;
  remaining = 100;

  private tokens() {
    this.tokenN += 1;
    return Response.json({ access_token: `a${this.tokenN}`, refresh_token: `r${this.tokenN}`, expires_in: 600 });
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const q = url.searchParams;
    if (url.host === "login.tado.com") {
      expect(q.get("client_id")).toBe(TADO_CLIENT_ID);
      if (url.pathname === "/oauth2/device_authorize") {
        return Response.json({ device_code: "dc", user_code: "ABC123", verification_uri: "https://login.tado.com/oauth2/device", expires_in: 300, interval: 0 });
      }
      if (url.pathname === "/oauth2/token") {
        if (q.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
          return this.approved ? this.tokens() : Response.json({ error: "authorization_pending" }, { status: 400 });
        }
        if (q.get("grant_type") === "refresh_token") {
          if (q.get("refresh_token") !== `r${this.tokenN}`) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return this.tokens();
        }
      }
      throw new Error(`unexpected login call ${url}`);
    }
    expect(url.host).toBe("my.tado.com");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer a${this.tokenN}`);
    const path = url.pathname.replace("/api/v2", "");
    this.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    this.remaining -= 1;
    const headers = { ratelimit: `"perday";r=${this.remaining}` };
    const body = (() => {
      if (path === "/me") return { homes: [{ id: 42 }] };
      if (path === "/homes/42") return { id: 42, generation: "PRE_LINE_X" };
      if (path === "/homes/42/zones") return ZONES;
      if (path === "/homes/42/zoneStates") return { zoneStates: { 1: STATE, 2: STATE, 3: STATE, 0: { setting: { power: "OFF" } } } };
      if (path === "/homes/42/state") return { presence: "HOME", presenceLocked: false };
      if (path === "/homes/42/weather") return { outsideTemperature: { celsius: 4.2 }, solarIntensity: { percentage: 10 }, weatherState: { value: "CLOUDY" } };
      if (path.endsWith("/overlay") || path === "/homes/42/presenceLock") return null;
      throw new Error(`unexpected API call ${method} ${path}`);
    })();
    return body === null ? new Response(null, { status: 204, headers }) : Response.json(body, { headers });
  };

  apiCalls(path: string, method = "GET") {
    return this.calls.filter((c) => c.path === path && c.method === method).length;
  }
}

let now = 1_800_000_000_000;
const clock = () => now;

function form(data: Record<string, string>) {
  return new URLSearchParams(data);
}

async function pkce() {
  const verifier = "v".repeat(20) + Math.random().toString(36).slice(2);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

function setup(password = PASSWORD) {
  const store = new MemoryStore();
  const tado = new FakeTado();
  const app = new App(store, { TADO_MCP_PASSWORD: password }, tado.fetch, clock);
  const call = (path: string, init?: RequestInit) => app.fetch(new Request(`${BASE}${path}`, init));
  return { store, tado, app, call };
}

async function linkTado(ctx: ReturnType<typeof setup>) {
  const start = await ctx.call("/setup", { method: "POST", body: form({ password: PASSWORD, action: "link" }) });
  expect(start.status).toBe(303);
  const status = new URL(start.headers.get("location")!);
  const waiting = await ctx.call(status.pathname + status.search);
  expect(await waiting.text()).toContain("user_code=ABC123");
  ctx.tado.approved = true;
  now += 1000;
  const done = await ctx.call(status.pathname + status.search);
  const html = await done.text();
  expect(html).toContain("tado linked");
  expect(html).toContain("Living Room");
}

async function connectClaude(ctx: ReturnType<typeof setup>) {
  const reg = await ctx.call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const auth = await ctx.call(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `${BASE}/mcp` })}`);
  const page = await auth.text();
  expect(page).toContain("claude.ai");
  const requestId = /name="request" value="([^"]+)"/.exec(page)![1];
  const consent = await ctx.call("/consent", { method: "POST", body: form({ request: requestId, password: PASSWORD, action: "allow" }) });
  expect(consent.status).toBe(303);
  const back = new URL(consent.headers.get("location")!);
  expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
  expect(back.searchParams.get("state")).toBe("xyz");
  const tok = await ctx.call("/token", { method: "POST", body: form({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: CALLBACK, client_id, code_verifier: verifier }) });
  expect(tok.status).toBe(200);
  const tokens = (await tok.json()) as { access_token: string; refresh_token: string };
  return { client_id, ...tokens };
}

let rpcId = 0;
async function mcp(ctx: ReturnType<typeof setup>, token: string, method: string, params: object = {}) {
  const res = await ctx.call("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

async function tool(ctx: ReturnType<typeof setup>, token: string, name: string, args: object = {}) {
  const r = await mcp(ctx, token, "tools/call", { name, arguments: args });
  const text = r.result.content[0].text as string;
  return { isError: Boolean(r.result.isError), text, data: r.result.isError ? null : JSON.parse(text) };
}

describe("hosted server", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it("requires a token for /mcp and advertises discovery", async () => {
    const r = await ctx.call("/mcp", { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    const prm = (await (await ctx.call("/.well-known/oauth-protected-resource/mcp")).json()) as any;
    expect(prm.resource).toBe(`${BASE}/mcp`);
    expect(prm.authorization_servers).toEqual([BASE]);
    const asm = (await (await ctx.call("/.well-known/oauth-authorization-server")).json()) as any;
    expect(asm.registration_endpoint).toBe(`${BASE}/register`);
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);
    const bad = await ctx.call("/mcp", { method: "POST", headers: { Authorization: "Bearer nope" }, body: "{}" });
    expect(bad.status).toBe(401);
  });

  it("links tado, connects Claude, and runs tools", async () => {
    await linkTado(ctx);
    const { access_token } = await connectClaude(ctx);

    const init = await mcp(ctx, access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.serverInfo.name).toBe("tado");
    const list = await mcp(ctx, access_token, "tools/list");
    expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(
      ["api_usage", "boost_all", "get_home_state", "get_weather", "get_zone_state", "list_zones", "resume_all_schedules", "resume_schedule", "set_presence", "set_temperature", "turn_off_zone"],
    );

    const state = await tool(ctx, access_token, "get_zone_state", { zone: "living" });
    expect(state.data.zones[0]).toMatchObject({ name: "Living Room", current_celsius: 19.4, target_celsius: 20, humidity_percent: 55.1, mode: "schedule" });
    await tool(ctx, access_token, "get_zone_state", {});
    expect(ctx.tado.apiCalls("/homes/42/zoneStates")).toBe(1); // cached

    const set = await tool(ctx, access_token, "set_temperature", { zone: "living room", temperature: 21, duration_minutes: 120 });
    expect(set.data).toMatchObject({ ok: true, zone: "Living Room", target_celsius: 21, until: "for 120 minutes" });
    const put = ctx.tado.calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/homes/42/zones/1/overlay");
    expect(put.body).toEqual({ setting: { type: "HEATING", power: "ON", temperature: { celsius: 21 } }, termination: { typeSkillBasedApp: "TIMER", durationInSeconds: 7200 } });
    await tool(ctx, access_token, "get_zone_state", {});
    expect(ctx.tado.apiCalls("/homes/42/zoneStates")).toBe(2); // write invalidated cache

    const tooHot = await tool(ctx, access_token, "set_temperature", { zone: "Bathroom", temperature: 30 });
    expect(tooHot.isError).toBe(true);
    expect(tooHot.text).toContain("outside the allowed range");

    const preview = await tool(ctx, access_token, "set_presence", { presence: "away" });
    expect(preview.data.needs_confirmation).toBe(true);
    expect(ctx.tado.apiCalls("/homes/42/presenceLock", "PUT")).toBe(0);
    await tool(ctx, access_token, "set_presence", { presence: "away", confirm: true });
    expect(ctx.tado.calls.at(-1)).toMatchObject({ method: "PUT", path: "/homes/42/presenceLock", body: { homePresence: "AWAY" } });

    const boost = await tool(ctx, access_token, "boost_all", { duration_minutes: 15, confirm: true });
    expect(boost.data.boosted).toEqual(["Living Room", "Bathroom", "Bedroom"]);

    const resume = await tool(ctx, access_token, "resume_schedule", { zone: "bedroom" });
    expect(resume.data.mode).toBe("schedule");
    expect(ctx.tado.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/homes/42/zones/3/overlay" });

    const usage = await tool(ctx, access_token, "api_usage");
    expect(usage.data.remaining_today).toBe(ctx.tado.remaining);
  });

  it("refreshes tado's rotating token and keeps the newest", async () => {
    await linkTado(ctx);
    const { access_token } = await connectClaude(ctx);
    expect(await ctx.store.get("tado:refresh")).toBe("r1");
    now += 11 * 60 * 1000; // access token expired
    await tool(ctx, access_token, "get_weather");
    expect(await ctx.store.get("tado:refresh")).toBe("r2");
    expect(ctx.tado.tokenN).toBe(2);
  });

  it("tells you to run /setup when tado isn't linked", async () => {
    const { access_token } = await connectClaude(ctx);
    const r = await tool(ctx, access_token, "list_zones");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("/setup");
  });

  it("rotates Claude's refresh tokens and rejects reuse", async () => {
    const t = await connectClaude(ctx);
    const refresh = () => ctx.call("/token", { method: "POST", body: form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id }) });
    expect((await refresh()).status).toBe(200);
    const again = await refresh();
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).error).toBe("invalid_grant");
  });

  it("access tokens expire", async () => {
    const t = await connectClaude(ctx);
    now += 3601 * 1000;
    const r = await ctx.call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${t.access_token}` }, body: "{}" });
    expect(r.status).toBe(401);
  });

  it("rejects wrong passwords, locks after repeated failures, and supports deny", async () => {
    const reg = await ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }) });
    const { client_id } = (await reg.json()) as any;
    const { challenge } = await pkce();
    const authorize = async () => {
      const html = await (await ctx.call(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256" })}`)).text();
      return /name="request" value="([^"]+)"/.exec(html)![1];
    };
    const id = await authorize();
    const wrong = await ctx.call("/consent", { method: "POST", body: form({ request: id, password: "nope", action: "allow" }) });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("Wrong password");
    for (let i = 0; i < 9; i++) await ctx.call("/consent", { method: "POST", body: form({ request: id, password: "nope", action: "allow" }) });
    const locked = await ctx.call("/consent", { method: "POST", body: form({ request: id, password: PASSWORD, action: "allow" }) });
    expect(await locked.text()).toContain("Too many wrong passwords");
    now += 11 * 60 * 1000;
    const id2 = await authorize();
    const deny = await ctx.call("/consent", { method: "POST", body: form({ request: id2, action: "deny" }) });
    expect(deny.headers.get("location")).toContain("error=access_denied");
  });

  it("one address can't lock the owner out, but many misses lock everyone", async () => {
    const reg = await ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }) });
    const { client_id } = (await reg.json()) as any;
    const { challenge } = await pkce();
    const html = await (await ctx.call(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256" })}`)).text();
    const id = /name="request" value="([^"]+)"/.exec(html)![1];
    const tryFrom = (ip: string, password: string) =>
      ctx.call("/setup", { method: "POST", headers: { "CF-Connecting-IP": ip }, body: form({ password, action: "disconnect" }) });
    for (let i = 0; i < 12; i++) await tryFrom("203.0.113.9", "nope");
    expect(await (await tryFrom("203.0.113.9", PASSWORD)).text()).toContain("Too many wrong passwords");
    // The owner, from another address, still gets in.
    const owner = await ctx.call("/consent", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" }, body: form({ request: id, password: PASSWORD, action: "allow" }) });
    expect(owner.status).toBe(303);
    // Spread over many addresses, 50 misses in an hour close the door for everyone.
    for (let i = 0; i < 50; i++) await tryFrom(`192.0.2.${i}`, "nope");
    expect(await (await tryFrom("198.51.100.1", PASSWORD)).text()).toContain("Too many wrong passwords");
    now += 61 * 60 * 1000;
    expect(await (await tryFrom("198.51.100.1", PASSWORD)).text()).toContain("All Claude connections were removed");
  });

  it("caps how many apps and sign-in requests strangers can store", async () => {
    const register = () => ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }) });
    for (let i = 0; i < 50; i++) expect((await register()).status).toBe(201);
    expect((await register()).status).toBe(503);
    now += 61 * 60 * 1000; // unused apps older than an hour make room
    const reg = await register();
    expect(reg.status).toBe(201);
    expect([...ctx.store.data.keys()].filter((k) => k.startsWith("client:")).length).toBeLessThanOrEqual(50);
    const { client_id } = (await reg.json()) as any;
    const { challenge } = await pkce();
    const authorize = () => ctx.call(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256" })}`);
    for (let i = 0; i < 50; i++) expect((await authorize()).status).toBe(200);
    expect((await authorize()).status).toBe(503);
    now += 11 * 60 * 1000;
    expect((await authorize()).status).toBe(200);
  });

  it("rejects a malformed Basic header instead of crashing", async () => {
    const r = await ctx.call("/token", { method: "POST", headers: { Authorization: "Basic %%%not-base64" }, body: form({ grant_type: "refresh_token", refresh_token: "x" }) });
    expect(r.status).toBe(401);
  });

  it("only lets Claude's redirect addresses register", async () => {
    const evil = await ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    expect(evil.status).toBe(400);
    const local = await ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["http://localhost:3118/callback"], token_endpoint_auth_method: "none" }) });
    expect(local.status).toBe(201);
  });

  it("PKCE is enforced", async () => {
    const reg = await ctx.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }) });
    const { client_id } = (await reg.json()) as any;
    const { challenge } = await pkce();
    const html = await (await ctx.call(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256" })}`)).text();
    const id = /name="request" value="([^"]+)"/.exec(html)![1];
    const consent = await ctx.call("/consent", { method: "POST", body: form({ request: id, password: PASSWORD, action: "allow" }) });
    const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
    const tok = await ctx.call("/token", { method: "POST", body: form({ grant_type: "authorization_code", code, client_id, code_verifier: "wrong-verifier-xxxxxxxxxxxxxxxxxxxxxxxxxxxx" }) });
    expect(tok.status).toBe(400);
  });

  it("setup needs the password and the server refuses to run without one", async () => {
    const wrong = await ctx.call("/setup", { method: "POST", body: form({ password: "nope", action: "link" }) });
    expect(await wrong.text()).toContain("Wrong password");
    const unconfigured = setup("short");
    expect((await unconfigured.call("/mcp", { method: "POST" })).status).toBe(503);
    const health = (await (await unconfigured.call("/health")).json()) as any;
    expect(health).toEqual({ ok: true, password_set: false, tado_linked: false });
  });

  it("parses tado's ratelimit header", () => {
    expect(parseRateLimit('"perday";r=87')).toEqual({ remaining: 87, refill: null });
    expect(parseRateLimit('"perday";r=0;t=3600')).toEqual({ remaining: 0, refill: 3600 });
  });

  it("serves stale data instead of spending the last calls", async () => {
    await linkTado(ctx);
    const { access_token } = await connectClaude(ctx);
    await tool(ctx, access_token, "get_weather");
    now += 20 * 60 * 1000;
    ctx.tado.remaining = 4;
    await ctx.store.put("tado:quota", { remaining: 3, refillAt: null, observedAt: now, calls: 5 });
    const w = await tool(ctx, access_token, "get_weather");
    expect(w.data.stale).toBe(true);
    expect(ctx.tado.apiCalls("/homes/42/weather")).toBe(1);
  });
});
