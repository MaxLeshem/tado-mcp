/** Small HTML pages: consent (password), tado setup, home. */

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
 body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
 input,button{font-size:1rem;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0}
 button{cursor:pointer} .muted{color:#666;font-size:.9rem} .err{color:#b00}
 .row{display:flex;gap:.5rem} .row button{flex:1} code{word-break:break-all}
</style>`;

export function page(title: string, body: string, status = 200, refreshSeconds?: number): Response {
  const meta = refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : "";
  return new Response(
    `<!doctype html><html><head><title>${esc(title)}</title>${meta}${STYLE}</head><body><h2>${esc(title)}</h2>${body}</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
      },
    },
  );
}

export const errorPage = (title: string, message: string, status = 400) => page(title, `<p>${esc(message)}</p>`, status);

export function consentPage(requestId: string, clientName: string, redirectHost: string, error?: string): Response {
  return page(
    "Allow access to your heating?",
    `<p><b>${esc(clientName)}</b> wants to control your tado heating.
     After you approve, you'll be sent back to <b>${esc(redirectHost)}</b>.</p>
     ${error ? `<p class="err">${esc(error)}</p>` : ""}
     <form method="post" action="/consent">
       <input type="hidden" name="request" value="${esc(requestId)}">
       <input type="password" name="password" placeholder="Server password" autocomplete="current-password" autofocus>
       <div class="row">
         <button name="action" value="allow">Allow</button>
         <button name="action" value="deny" formnovalidate>Deny</button>
       </div>
     </form>`,
    error ? 401 : 200,
  );
}

export function setupPage(linked: boolean, error?: string): Response {
  return page(
    "Link your tado account",
    `${linked ? "<p>A tado account is already linked. Linking again replaces it.</p>" : ""}
     ${error ? `<p class="err">${esc(error)}</p>` : ""}
     <form method="post" action="/setup">
       <input type="password" name="password" placeholder="Server password" autocomplete="current-password" autofocus>
       <button name="action" value="link">Start</button>
       ${linked ? `<button name="action" value="disconnect" class="muted">Disconnect all Claude connections</button>` : ""}
     </form>`,
    error ? 401 : 200,
  );
}

export function setupWaiting(tadoUrl: string, statusUrl: string): Response {
  return page(
    "Approve in tado",
    `<p>1. Open this link, sign in to tado and approve:</p>
     <p><a href="${esc(tadoUrl)}" target="_blank" rel="noopener">${esc(tadoUrl)}</a></p>
     <p>2. Come back to this page. It checks every few seconds.</p>
     <p class="muted"><a href="${esc(statusUrl)}">Check now</a></p>`,
    200,
    5,
  );
}

export function setupDone(origin: string, zones: string[]): Response {
  return page(
    "tado linked ✅",
    `<p>Found your rooms: ${esc(zones.join(", ") || "(none)")}.</p>
     <p>Now add this server in Claude: <b>Settings → Connectors → Add custom connector</b>, with the URL</p>
     <p><code>${esc(origin)}/mcp</code></p>`,
  );
}

export function homePage(origin: string, linked: boolean, passwordSet: boolean): Response {
  return page(
    "tado MCP server",
    `${passwordSet ? "" : '<p class="err">Set the TADO_MCP_PASSWORD secret (at least 12 characters) in the Cloudflare dashboard first.</p>'}
     <p>tado account: ${linked ? "linked ✅" : 'not linked yet — <a href="/setup">link it</a>'}</p>
     <p>To use it in Claude, add a custom connector with this URL:</p>
     <p><code>${esc(origin)}/mcp</code></p>
     <p class="muted"><a href="/setup">Re-link tado / disconnect Claude</a></p>`,
  );
}
