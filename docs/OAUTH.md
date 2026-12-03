# Staff-only access with Google Workspace OAuth

When `GOOGLE_CLIENT_ID` is set, the HTTP server (`dist/http-streamable.js`) becomes an
OAuth 2.1 protected MCP resource **and** its own authorization server. Staff log in with
their Google Workspace account; every person calls Kommo with **their own Kommo
integration** ("Agente de <Name>") and its own long-lived token, so Kommo attributes each
change to that agent. The static `MCP_AUTH_TOKEN` is ignored in this mode. stdio mode is
unchanged (single user, `KOMMO_ACCESS_TOKEN`).

## Flow

```
MCP client ──(1) POST /mcp, no token──────────────▶ 401 + WWW-Authenticate: resource_metadata=…
           ──(2) GET /.well-known/oauth-protected-resource/mcp, /.well-known/oauth-authorization-server
           ──(3) DCR (POST /oauth/register) or Client ID Metadata Document
           ──(4) GET /oauth/authorize (PKCE S256) ──▶ redirect to Google (hd=<domain>)
Google     ──(5) GET /oauth/google/callback ──▶ server checks hd claim, email_verified,
                                                 nonce, and the staff file ──▶ code to client
MCP client ──(6) POST /oauth/token (code + verifier) ──▶ access token (1 h) + refresh token
           ──(7) POST /mcp, Bearer token ──▶ Kommo API with that person's integration token
```

## Controls

| Control                                                                                                                   | Where                                    |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Only the Workspace domain(s) in `GOOGLE_WORKSPACE_DOMAINS` (verified `hd` claim, not just the hint)                       | `src/auth/oauth.ts` `googleCallback`     |
| Only people listed in `MCP_STAFF_FILE`; edits apply within ~2 s, a broken file suspends everyone (fail closed)            | `src/auth/staff-registry.ts`             |
| Per-person Kommo token; nobody shares a key                                                                               | `kommoFor()` in `src/http-streamable.ts` |
| Roles: `"write": true` grants `kommo:write`; others are read-only regardless of the scope requested                       | `authenticate()`, `src/mcp/server.ts`    |
| PKCE S256 mandatory, single-use codes (60 s), audience-bound tokens (RFC 8707 `resource`), `iss` in redirects (RFC 9207)  | `src/auth/oauth.ts`                      |
| Redirect URIs restricted to loopback (any port), `https://claude.ai/api/mcp/auth_callback`, and `MCP_OAUTH_REDIRECT_URIS` | `redirectAllowedByPolicy`                |
| Refresh tokens rotate; sessions end `MCP_OAUTH_SESSION_TTL` after Google login (default 7 days)                           | `token()`                                |
| Audit log: one JSON line per tool call with email, agent, client, tool, numeric ids, outcome; never CRM content or tokens | `src/mcp/server.ts`                      |
| `KOMMO_BASE_URL` must be `*.kommo.com` (override: `KOMMO_ALLOWED_HOST_SUFFIXES`)                                          | `validateRuntimeConfig`                  |

**Network egress added:** `oauth2.googleapis.com` (code exchange; identity data only) and,
for client metadata documents, only hosts in `MCP_OAUTH_CIMD_HOSTS` (default `claude.ai`).
No CRM data goes to either.

**Known limits:** tokens are signed with `MCP_OAUTH_SIGNING_SECRET`; rotating it logs everyone
out. Refresh-token reuse detection and single-use codes are per process (run one instance,
or accept that a restart forgets them). Offboarding = remove the person from the staff file
(immediate) and delete their Kommo integration.

## Setup

1. **Google Cloud console** → APIs & Services → Credentials → OAuth client ID, type _Web
   application_. Authorized redirect URI: `https://<your-host>/oauth/google/callback`.
   Set the OAuth consent screen to **Internal** so only your Workspace can use it.
2. **Kommo**: for each staff member create a private integration named
   `Agente de <Name>` and generate a long-lived token. Create it from an account whose
   rights match what that person should be able to do.
3. **Staff file** (outside the repo, `chmod 600`), see `staff.example.json`:
   ```json
   {
     "ana@example.com": { "agent_name": "Agente de Ana", "kommo_token": "…", "write": true },
     "rui@example.com": { "agent_name": "Agente de Rui", "kommo_token": "…" }
   }
   ```
4. **Environment**:
   ```
   KOMMO_BASE_URL=https://<account>.kommo.com
   MCP_PUBLIC_URL=https://mcp.example.com
   GOOGLE_CLIENT_ID=…apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=…
   GOOGLE_WORKSPACE_DOMAINS=example.com
   MCP_OAUTH_SIGNING_SECRET=$(openssl rand -hex 32)
   MCP_STAFF_FILE=/etc/kommo-mcp/staff.json   # set by compose.yaml when using it
   MCP_TRUST_PROXY=1                          # set by compose.yaml when using it
   ```
5. Run behind a TLS reverse proxy (nginx example: [`nginx.conf.example`](nginx.conf.example)) that forwards `https://mcp.example.com` to the server on
   `127.0.0.1:3001`. claude.ai connectors call from Anthropic's egress range
   (`160.79.104.0/21`), so the endpoint must be reachable from there.

## Deploy with Docker Compose

```bash
git clone https://github.com/illaylegal/kommo-mcp && cd kommo-mcp
cp env.example .env && chmod 600 .env          # fill in the OAuth block + KOMMO_BASE_URL
cp staff.example.json staff.json               # one entry per staff member
cp domain-notes.example.md domain-notes.md      # company conventions for the model
sudo chown 10001:10001 staff.json && sudo chmod 600 staff.json   # container user
docker compose up -d --build
curl -s http://127.0.0.1:4343/health           # then point nginx at 127.0.0.1:4343
```

`compose.yaml` binds the port to loopback only, mounts `staff.json` as a read-only secret,
runs with a read-only filesystem, no Linux capabilities, `no-new-privileges`, a 1 GB memory
cap, and rotated logs (the audit trail is on stderr: `docker compose logs kommo-mcp`).
Set `KOMMO_MCP_PORT` / `KOMMO_MCP_STAFF_FILE` in the shell or a root `.env` to change the
host port or staff file location. Edits to `staff.json` apply without a restart; after
editing `.env`, run `docker compose up -d`. Update with `git pull && docker compose up -d --build`.

## Clients

- **claude.ai / Claude Desktop / mobile**: Settings → Connectors → Add custom connector →
  `https://mcp.example.com/mcp`. Claude registers itself via DCR.
- **Claude Code**: `claude mcp add --transport http kommo https://mcp.example.com/mcp`
  (uses its client metadata document on `claude.ai` with a loopback redirect).
- **Other clients / local models** (Cursor, VS Code, LM Studio, Open WebUI…): any client with
  MCP OAuth support works with loopback redirects. For clients without OAuth, bridge with
  `npx mcp-remote https://mcp.example.com/mcp`. Web clients with an HTTPS callback need that
  exact URI in `MCP_OAUTH_REDIRECT_URIS`.
