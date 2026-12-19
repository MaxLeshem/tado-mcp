/**
 * A small single-owner OAuth 2.1 authorization server, as Claude's custom connectors expect:
 * protected-resource + authorization-server metadata, dynamic client registration,
 * authorization code + S256 PKCE, rotating refresh tokens. Approving a connection
 * requires the owner password (secret TADO_MCP_PASSWORD).
 */
import { consentPage, errorPage } from "./pages";
import { randomToken, safeEqual, sha256, type Store } from "./store";

export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 90 * 24 * 3600;
const CODE_TTL = 300;
const PENDING_TTL = 600;
// Wrong passwords: one address is locked for 10 minutes after 10 misses; the whole
// server stops accepting passwords for a while after 50 misses in an hour (from any
// mix of addresses). So a stranger can't lock the owner out from one address, and
// guessing stays limited to about 1,200 tries a day in total.
const MAX_FAILURES_PER_IP = 10;
const IP_WINDOW = 600;
const MAX_FAILURES_TOTAL = 50;
const TOTAL_WINDOW = 3600;
// Anyone can register a client or open /authorize, so cap what they can store.
const MAX_CLIENTS = 50;
const MAX_PENDING = 50;
const MAX_REDIRECTS = 10;
const UNUSED_CLIENT_GRACE = 3600;
export const MIN_PASSWORD_LENGTH = 12;

const CLAUDE_CALLBACKS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);

export function redirectAllowed(uri: string): boolean {
  if (CLAUDE_CALLBACKS.has(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  // RFC 8252: loopback redirects match regardless of port.
  try {
    const u = new URL(uri);
    if (!(u.hostname === "localhost" || u.hostname === "127.0.0.1")) return false;
    return registered.some((r) => {
      const ru = new URL(r);
      return ru.protocol === u.protocol && ru.hostname === u.hostname && ru.pathname === u.pathname;
    });
  } catch {
    return false;
  }
}

interface Failure {
  t: number;
  ip: string;
}

export const clientIp = (request: Request) => request.headers.get("CF-Connecting-IP") ?? "";

interface Client {
  client_id: string;
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  created: number;
}

interface Pending {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope?: string;
  resource?: string;
  expiresAt: number;
}

interface Grant {
  clientId: string;
  scope?: string;
  resource?: string;
  expiresAt: number;
}

interface CodeGrant extends Grant {
  redirectUri: string;
  codeChallenge: string;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export class OAuthServer {
  constructor(
    private store: Store,
    private password: string,
    private now = () => Date.now(),
  ) {}

  // ------------------------------------------------------------ password gate

  private async failures(): Promise<Failure[]> {
    const raw = (await this.store.get<unknown[]>("auth:fails")) ?? [];
    return raw
      .map((f) => (typeof f === "number" ? { t: f, ip: "" } : (f as Failure)))
      .filter((f) => this.now() - f.t < TOTAL_WINDOW * 1000);
  }

  async locked(ip = ""): Promise<boolean> {
    const fails = await this.failures();
    if (fails.length >= MAX_FAILURES_TOTAL) return true;
    return fails.filter((f) => f.ip === ip && this.now() - f.t < IP_WINDOW * 1000).length >= MAX_FAILURES_PER_IP;
  }

  /** Returns "ok", "wrong" or "locked". `ip` is the caller's address (CF-Connecting-IP). */
  async checkPassword(attempt: string, ip = ""): Promise<"ok" | "wrong" | "locked"> {
    if (!this.password || this.password.length < MIN_PASSWORD_LENGTH) return "locked";
    if (await this.locked(ip)) return "locked";
    if (safeEqual(attempt, this.password)) return "ok";
    const fails = await this.failures();
    fails.push({ t: this.now(), ip });
    await this.store.put("auth:fails", fails.slice(-MAX_FAILURES_TOTAL));
    return (await this.locked(ip)) ? "locked" : "wrong";
  }

  // ------------------------------------------------------------ discovery

  protectedResource(origin: string) {
    return json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "tado heating",
    });
  }

  authorizationServer(origin: string) {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      revocation_endpoint: `${origin}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
    });
  }

  unauthorized(origin: string) {
    return json({ error: "invalid_token", error_description: "Authentication required" }, 401, {
      "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    });
  }

  // ------------------------------------------------------------ registration

  async register(request: Request): Promise<Response> {
    let meta: any;
    try {
      meta = await request.json();
    } catch {
      return oauthError("invalid_client_metadata", "Body must be JSON");
    }
    const redirects: unknown = meta?.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length === 0 || !redirects.every((r) => typeof r === "string")) {
      return oauthError("invalid_redirect_uri", "redirect_uris is required");
    }
    if (redirects.length > MAX_REDIRECTS) return oauthError("invalid_redirect_uri", "Too many redirect_uris");
    const bad = (redirects as string[]).find((r) => !redirectAllowed(r));
    if (bad) return oauthError("invalid_redirect_uri", `Redirect URI not allowed for this server: ${bad}`);
    const grantTypes: string[] = meta.grant_types ?? ["authorization_code"];
    if (!grantTypes.includes("authorization_code")) return oauthError("invalid_client_metadata", "grant_types must include authorization_code");
    const method: string = meta.token_endpoint_auth_method ?? "client_secret_post";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
      return oauthError("invalid_client_metadata", `token_endpoint_auth_method ${method} is not supported`);
    }
    if (!(await this.makeRoomForClient())) {
      return oauthError("temporarily_unavailable", "Too many registered apps. Use 'Disconnect all' on /setup, then try again.", 503);
    }
    const client: Client = {
      client_id: crypto.randomUUID(),
      client_secret: method === "none" ? undefined : randomToken(32),
      client_name: typeof meta.client_name === "string" ? meta.client_name.slice(0, 100) : undefined,
      redirect_uris: redirects as string[],
      token_endpoint_auth_method: method,
      created: Math.floor(this.now() / 1000),
    };
    await this.store.put(`client:${client.client_id}`, client);
    return json(
      {
        ...meta,
        client_id: client.client_id,
        client_id_issued_at: client.created,
        ...(client.client_secret ? { client_secret: client.client_secret, client_secret_expires_at: 0 } : {}),
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: method,
        grant_types: grantTypes,
        response_types: ["code"],
      },
      201,
    );
  }

  /** Drop registered apps that never got a token, oldest first, until there's room for one more. */
  private async makeRoomForClient(): Promise<boolean> {
    const clients = await this.store.list<Client>({ prefix: "client:" });
    if (clients.size < MAX_CLIENTS) return true;
    const inUse = new Set<string>();
    for (const prefix of ["access:", "refresh:", "code:"]) {
      for (const g of (await this.store.list<Grant>({ prefix })).values()) if (g.expiresAt > this.now()) inUse.add(g.clientId);
    }
    const cutoff = this.now() / 1000 - UNUSED_CLIENT_GRACE;
    const unused = [...clients.values()]
      .filter((c) => !inUse.has(c.client_id) && c.created < cutoff)
      .sort((a, b) => a.created - b.created);
    let size = clients.size;
    for (const c of unused) {
      if (size < MAX_CLIENTS) break;
      await this.store.delete(`client:${c.client_id}`);
      size--;
    }
    return size < MAX_CLIENTS;
  }

  // ------------------------------------------------------------ authorize + consent

  async authorize(request: Request): Promise<Response> {
    const p = new URL(request.url).searchParams;
    const client = await this.store.get<Client>(`client:${p.get("client_id") ?? ""}`);
    if (!client) return errorPage("Unknown app", "This connection request isn't valid. Start again from Claude.", 400);
    const redirectUri = p.get("redirect_uri") ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
    if (!redirectMatches(client.redirect_uris, redirectUri)) {
      return errorPage("Invalid request", "The return address doesn't match this app.", 400);
    }
    const back = (error: string, description: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set("error", error);
      u.searchParams.set("error_description", description);
      if (p.get("state")) u.searchParams.set("state", p.get("state")!);
      return Response.redirect(u.toString(), 302);
    };
    if (p.get("response_type") !== "code") return back("unsupported_response_type", "Only code is supported");
    const challenge = p.get("code_challenge");
    if (!challenge || (p.get("code_challenge_method") ?? "plain") !== "S256") {
      return back("invalid_request", "PKCE with S256 is required");
    }
    const pendingNow = await this.store.list<Pending>({ prefix: "pending:" });
    let live = 0;
    for (const [key, value] of pendingNow) {
      if (value.expiresAt < this.now()) await this.store.delete(key);
      else live++;
    }
    if (live >= MAX_PENDING) return errorPage("Busy", "Too many sign-in requests are open. Wait 10 minutes and try again.", 503);
    const id = randomToken(24);
    const pending: Pending = {
      clientId: client.client_id,
      redirectUri,
      codeChallenge: challenge,
      state: p.get("state") ?? undefined,
      scope: p.get("scope") ?? undefined,
      resource: p.get("resource") ?? undefined,
      expiresAt: this.now() + PENDING_TTL * 1000,
    };
    await this.store.put(`pending:${id}`, pending);
    return consentPage(id, client.client_name ?? "An app", new URL(redirectUri).hostname);
  }

  async consent(request: Request): Promise<Response> {
    const form = await request.formData();
    const id = String(form.get("request") ?? "");
    const pending = await this.store.get<Pending>(`pending:${id}`);
    if (!pending || pending.expiresAt < this.now()) {
      return errorPage("Link expired", "This sign-in link has expired. Start connecting again from Claude.", 400);
    }
    const client = await this.store.get<Client>(`client:${pending.clientId}`);
    const redirect = new URL(pending.redirectUri);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    if (form.get("action") === "deny") {
      await this.store.delete(`pending:${id}`);
      redirect.searchParams.set("error", "access_denied");
      return Response.redirect(redirect.toString(), 303);
    }
    const result = await this.checkPassword(String(form.get("password") ?? ""), clientIp(request));
    if (result !== "ok") {
      return consentPage(id, client?.client_name ?? "An app", redirect.hostname,
        result === "locked" ? "Too many wrong passwords. Try again later." : "Wrong password.");
    }
    await this.store.delete(`pending:${id}`);
    const code = randomToken(32);
    const grant: CodeGrant = {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      resource: pending.resource,
      expiresAt: this.now() + CODE_TTL * 1000,
    };
    await this.store.put(`code:${await sha256(code)}`, grant);
    redirect.searchParams.set("code", code);
    return Response.redirect(redirect.toString(), 303);
  }

  // ------------------------------------------------------------ token

  private async authenticateClient(request: Request, form: FormData): Promise<Client | null> {
    let id = String(form.get("client_id") ?? "");
    let secret = form.get("client_secret") ? String(form.get("client_secret")) : undefined;
    const basic = request.headers.get("Authorization");
    if (basic?.startsWith("Basic ")) {
      try {
        const decoded = atob(basic.slice(6));
        const colon = decoded.indexOf(":");
        if (colon < 0) return null;
        id = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      } catch {
        return null;
      }
    }
    const client = await this.store.get<Client>(`client:${id}`);
    if (!client) return null;
    if (client.client_secret && !(secret && safeEqual(secret, client.client_secret))) return null;
    return client;
  }

  private async issue(clientId: string, scope?: string, resource?: string): Promise<Response> {
    const access = randomToken(32);
    const refresh = randomToken(32);
    const now = this.now();
    await this.store.put(`access:${await sha256(access)}`, { clientId, scope, resource, expiresAt: now + ACCESS_TTL * 1000 } satisfies Grant);
    await this.store.put(`refresh:${await sha256(refresh)}`, { clientId, scope, resource, expiresAt: now + REFRESH_TTL * 1000 } satisfies Grant);
    await this.purgeExpired();
    return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, ...(scope ? { scope } : {}) });
  }

  private async purgeExpired() {
    for (const prefix of ["access:", "refresh:", "code:", "pending:"]) {
      for (const [key, value] of await this.store.list<{ expiresAt: number }>({ prefix })) {
        if (value.expiresAt < this.now()) await this.store.delete(key);
      }
    }
  }

  async token(request: Request): Promise<Response> {
    const form = await request.formData();
    const client = await this.authenticateClient(request, form);
    if (!client) return oauthError("invalid_client", "Unknown client or bad credentials", 401);
    const grantType = form.get("grant_type");

    if (grantType === "authorization_code") {
      const code = String(form.get("code") ?? "");
      const key = `code:${await sha256(code)}`;
      const grant = await this.store.get<CodeGrant>(key);
      await this.store.delete(key); // single use
      if (!grant || grant.clientId !== client.client_id || grant.expiresAt < this.now()) {
        return oauthError("invalid_grant", "Invalid or expired code");
      }
      const redirectUri = form.get("redirect_uri");
      if (redirectUri && redirectUri !== grant.redirectUri) return oauthError("invalid_grant", "redirect_uri mismatch");
      const verifier = String(form.get("code_verifier") ?? "");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const expected = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      if (!verifier || !safeEqual(expected, grant.codeChallenge)) return oauthError("invalid_grant", "PKCE verification failed");
      return this.issue(client.client_id, grant.scope, grant.resource);
    }

    if (grantType === "refresh_token") {
      const key = `refresh:${await sha256(String(form.get("refresh_token") ?? ""))}`;
      const grant = await this.store.get<Grant>(key);
      if (!grant || grant.clientId !== client.client_id || grant.expiresAt < this.now()) {
        return oauthError("invalid_grant", "Invalid or expired refresh token");
      }
      await this.store.delete(key); // rotate
      return this.issue(client.client_id, grant.scope, grant.resource);
    }

    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  async revoke(request: Request): Promise<Response> {
    const form = await request.formData();
    const token = String(form.get("token") ?? "");
    const h = await sha256(token);
    await this.store.delete(`access:${h}`);
    await this.store.delete(`refresh:${h}`);
    return new Response(null, { status: 200 });
  }

  /** Validate a bearer token for /mcp. */
  async verify(request: Request): Promise<boolean> {
    const header = request.headers.get("Authorization") ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const grant = await this.store.get<Grant>(`access:${await sha256(header.slice(7).trim())}`);
    return Boolean(grant && grant.expiresAt > this.now());
  }

  /** Forget every connected app (used by /setup "disconnect all"). */
  async disconnectAll(): Promise<void> {
    for (const prefix of ["client:", "access:", "refresh:", "code:", "pending:"]) {
      for (const key of (await this.store.list({ prefix })).keys()) await this.store.delete(key);
    }
  }
}
