/**
 * tado° cloud API client: device-code sign-in, rotating refresh token, quota tracking.
 *
 * tado rotates the refresh token on every refresh and cancels the old one, so the
 * current one is kept in the Durable Object's storage, and refreshes are serialized
 * with an in-memory lock (there is exactly one Durable Object instance).
 */
import type { Store } from "./store";

// tado's published public client ID for the device-code flow:
// https://help.tado.com/en/articles/8565472-how-do-i-authenticate-to-access-the-rest-api
export const TADO_CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46";
const LOGIN = "https://login.tado.com/oauth2";
const API = "https://my.tado.com/api/v2";

export class TadoError extends Error {}
export class NotLinkedError extends TadoError {}

export interface Quota {
  remaining: number | null;
  refillAt: number | null; // epoch ms
  observedAt: number | null;
  calls: number;
}

interface AccessState {
  token: string;
  expiresAt: number;
}

export interface DeviceLogin {
  deviceCode: string;
  url: string;
  expiresAt: number;
  interval: number;
  lastPoll: number;
  state: "waiting" | "done" | "failed";
  error?: string;
}

export function parseRateLimit(header: string | null): { remaining: number | null; refill: number | null } {
  if (!header) return { remaining: null, refill: null };
  const r = /(?:^|;)\s*r=(\d+)/.exec(header);
  const t = /(?:^|;)\s*t=(\d+)/.exec(header);
  return { remaining: r ? Number(r[1]) : null, refill: t ? Number(t[1]) : null };
}

type Fetch = typeof fetch;

export class TadoClient {
  private refreshing: Promise<string> | null = null;
  constructor(private store: Store, private fetcher: Fetch = (...a) => fetch(...a), private now = () => Date.now()) {}

  // ---------------------------------------------------------------- sign-in

  async isLinked(): Promise<boolean> {
    return Boolean(await this.store.get<string>("tado:refresh"));
  }

  async startLogin(): Promise<DeviceLogin> {
    const url = `${LOGIN}/device_authorize?${new URLSearchParams({ client_id: TADO_CLIENT_ID, scope: "offline_access" })}`;
    const res = await this.fetcher(url, { method: "POST" });
    if (!res.ok) throw new TadoError(`tado sign-in could not start (HTTP ${res.status}).`);
    const body = (await res.json()) as {
      device_code: string; user_code: string; verification_uri: string;
      verification_uri_complete?: string; expires_in: number; interval?: number;
    };
    const login: DeviceLogin = {
      deviceCode: body.device_code,
      url: body.verification_uri_complete ?? `${body.verification_uri}?user_code=${encodeURIComponent(body.user_code)}`,
      expiresAt: this.now() + body.expires_in * 1000,
      interval: (body.interval ?? 5) * 1000,
      lastPoll: 0,
      state: "waiting",
    };
    await this.store.put("tado:device", login);
    return login;
  }

  /** Check once whether the user approved the device login. Safe to call on every page refresh. */
  async pollLogin(): Promise<DeviceLogin | undefined> {
    const login = await this.store.get<DeviceLogin>("tado:device");
    if (!login || login.state !== "waiting") return login;
    if (this.now() > login.expiresAt) {
      login.state = "failed";
      login.error = "The tado link expired. Start again.";
    } else if (this.now() - login.lastPoll >= login.interval) {
      login.lastPoll = this.now();
      const url = `${LOGIN}/token?${new URLSearchParams({
        client_id: TADO_CLIENT_ID,
        device_code: login.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      })}`;
      const res = await this.fetcher(url, { method: "POST" });
      if (res.ok) {
        await this.saveTokens((await res.json()) as TokenResponse);
        await this.store.delete("tado:home");
        await this.clearCache();
        login.state = "done";
      } else {
        const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
        if (err !== "authorization_pending" && err !== "slow_down") {
          login.state = "failed";
          login.error = `tado sign-in failed (${err ?? res.status}).`;
        }
      }
    }
    await this.store.put("tado:device", login);
    return login;
  }

  // ---------------------------------------------------------------- tokens

  private async saveTokens(body: TokenResponse): Promise<string> {
    await this.store.put("tado:refresh", body.refresh_token);
    const access: AccessState = { token: body.access_token, expiresAt: this.now() + (body.expires_in - 30) * 1000 };
    await this.store.put("tado:access", access);
    return access.token;
  }

  private async accessToken(): Promise<string> {
    const access = await this.store.get<AccessState>("tado:access");
    if (access && access.expiresAt > this.now()) return access.token;
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => (this.refreshing = null));
    }
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const refresh = await this.store.get<string>("tado:refresh");
    if (!refresh) throw new NotLinkedError("No tado account is linked yet. Open this server's /setup page to link it.");
    const url = `${LOGIN}/token?${new URLSearchParams({
      client_id: TADO_CLIENT_ID, grant_type: "refresh_token", refresh_token: refresh,
    })}`;
    const res = await this.fetcher(url, { method: "POST" });
    if (res.status === 400 || res.status === 401) {
      await this.store.delete("tado:refresh");
      await this.store.delete("tado:access");
      throw new NotLinkedError("The tado sign-in expired or was revoked. Open this server's /setup page to link it again.");
    }
    if (!res.ok) throw new TadoError(`tado sign-in refresh failed (HTTP ${res.status}).`);
    return this.saveTokens((await res.json()) as TokenResponse);
  }

  // ---------------------------------------------------------------- API

  async quota(): Promise<Quota> {
    const q = (await this.store.get<Quota>("tado:quota")) ?? { remaining: null, refillAt: null, observedAt: null, calls: 0 };
    if (q.refillAt !== null && this.now() >= q.refillAt) q.remaining = null;
    return q;
  }

  private async recordQuota(header: string | null): Promise<void> {
    const q = await this.quota();
    q.calls += 1;
    const { remaining, refill } = parseRateLimit(header);
    if (remaining !== null) {
      q.remaining = remaining;
      q.observedAt = this.now();
      q.refillAt = refill !== null ? this.now() + refill * 1000 : null;
    }
    await this.store.put("tado:quota", q);
  }

  private async raw(method: string, path: string, body?: unknown): Promise<unknown> {
    const token = await this.accessToken();
    const res = await this.fetcher(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    await this.recordQuota(res.headers.get("ratelimit"));
    if (res.status === 401) {
      await this.store.delete("tado:access");
      throw new TadoError("tado rejected the request (401). Try again.");
    }
    if (res.status === 429) throw new TadoError("tado's daily API limit is used up.");
    if (!res.ok) throw new TadoError(`tado API error: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  private async homeId(): Promise<number> {
    const cached = await this.store.get<number>("tado:home");
    if (cached) return cached;
    const me = (await this.raw("GET", "/me")) as { homes?: { id: number }[] };
    const id = me.homes?.[0]?.id;
    if (!id) throw new TadoError("This tado account has no home.");
    const home = (await this.raw("GET", `/homes/${id}`)) as { generation?: string };
    if (home.generation === "LINE_X") throw new TadoError("This is a tado X home; only V3/V3+ is supported.");
    await this.store.put("tado:home", id);
    return id;
  }

  async home(method: string, path: string, body?: unknown): Promise<any> {
    return this.raw(method, `/homes/${await this.homeId()}${path}`, body);
  }

  async clearCache(): Promise<void> {
    for (const key of (await this.store.list({ prefix: "cache:" })).keys()) await this.store.delete(key);
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}
