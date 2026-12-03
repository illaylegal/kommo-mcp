import express, { type Request, type Response, type Router } from 'express';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { TokenSigner, ReplayGuard, nowSeconds, pkceS256, randomId } from './signed-token.js';
import { StaffRegistry, type StaffMember } from './staff-registry.js';

/**
 * OAuth 2.1 authorization server + resource-server guard for the MCP endpoint.
 *
 * The server is its own authorization server (so any MCP client can use
 * dynamic client registration or a client ID metadata document) and delegates
 * the actual user login to Google, restricted to one or more Google Workspace
 * domains. Tokens are HS256 JWTs signed with MCP_OAUTH_SIGNING_SECRET; the
 * staff registry decides who may log in and with which Kommo credentials.
 *
 * Network egress added by this module: Google's token endpoint (code
 * exchange) and, for client ID metadata documents, only hosts listed in
 * MCP_OAUTH_CIMD_HOSTS. No CRM data is sent to either.
 */

export const SCOPE_READ = 'kommo:read';
export const SCOPE_WRITE = 'kommo:write';
const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE];
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export interface OAuthConfig {
  /** Public HTTPS origin of this server, e.g. https://mcp.example.com */
  publicUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  allowedDomains: string[];
  signingSecret: string;
  staffRegistryPath: string;
  accessTokenTtlSeconds: number;
  sessionTtlSeconds: number;
  extraRedirectUris: string[];
  cimdHosts: string[];
  googleTokenEndpoint?: string;
  fetchImpl?: typeof fetch;
}

export interface StaffPrincipal {
  email: string;
  agentName: string;
  kommoToken: string;
  canWrite: boolean;
  clientId: string;
}

function csv(value: string | undefined): string[] {
  return (
    value
      ?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean) ?? []
  );
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0)
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}

/** Returns undefined when OAuth is not configured (GOOGLE_CLIENT_ID unset). */
export function loadOAuthConfig(env: NodeJS.ProcessEnv = process.env): OAuthConfig | undefined {
  if (!env.GOOGLE_CLIENT_ID) return undefined;
  const missing = [
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_WORKSPACE_DOMAINS',
    'MCP_PUBLIC_URL',
    'MCP_OAUTH_SIGNING_SECRET',
    'MCP_STAFF_FILE',
  ].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`OAuth is enabled but missing: ${missing.join(', ')}`);
  const publicUrl = new URL(env.MCP_PUBLIC_URL!);
  if (publicUrl.protocol !== 'https:' && !isLoopbackHostname(publicUrl.hostname)) {
    throw new Error('MCP_PUBLIC_URL must use HTTPS');
  }
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('MCP_PUBLIC_URL must be an origin without path, e.g. https://mcp.example.com');
  }
  const extraRedirectUris = csv(env.MCP_OAUTH_REDIRECT_URIS);
  for (const uri of extraRedirectUris) {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'https:' || parsed.hash) {
      throw new Error(`MCP_OAUTH_REDIRECT_URIS entries must be https without fragment: ${uri}`);
    }
  }
  return {
    publicUrl: publicUrl.origin,
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET!,
    allowedDomains: csv(env.GOOGLE_WORKSPACE_DOMAINS).map((domain) => domain.toLowerCase()),
    signingSecret: env.MCP_OAUTH_SIGNING_SECRET!,
    staffRegistryPath: env.MCP_STAFF_FILE!,
    accessTokenTtlSeconds: positiveInt(env.MCP_OAUTH_ACCESS_TTL, 3600, 'MCP_OAUTH_ACCESS_TTL'),
    sessionTtlSeconds: positiveInt(env.MCP_OAUTH_SESSION_TTL, 7 * 86400, 'MCP_OAUTH_SESSION_TTL'),
    extraRedirectUris,
    cimdHosts:
      env.MCP_OAUTH_CIMD_HOSTS !== undefined ? csv(env.MCP_OAUTH_CIMD_HOSTS) : ['claude.ai'],
  };
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isLoopbackRedirect(uri: URL): boolean {
  return uri.protocol === 'http:' && isLoopbackHostname(uri.hostname);
}

function parseUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Loopback redirects match ignoring the port (RFC 8252 §7.3). */
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = parseUrl(registered);
  const b = parseUrl(requested);
  if (!a || !b || !isLoopbackRedirect(a) || !isLoopbackRedirect(b)) return false;
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search && !b.hash;
}

interface ClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

function first(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function noStore(res: Response): Response {
  return res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache');
}

export class OAuthService {
  readonly resourceUrl: string;
  readonly resourceMetadataUrl: string;
  private readonly signer: TokenSigner;
  private readonly replay = new ReplayGuard();
  private readonly cimdCache = new Map<string, { record: ClientRecord; expiresAt: number }>();
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: OAuthConfig,
    readonly staff: StaffRegistry,
    private readonly log: (event: Record<string, unknown>) => void = () => undefined,
  ) {
    this.signer = new TokenSigner(config.signingSecret);
    this.resourceUrl = `${config.publicUrl}/mcp`;
    this.resourceMetadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private redirectAllowedByPolicy(uri: string): boolean {
    const parsed = parseUrl(uri);
    if (!parsed || parsed.hash) return false;
    if (isLoopbackRedirect(parsed)) return true;
    return uri === CLAUDE_CALLBACK || this.config.extraRedirectUris.includes(uri);
  }

  protectedResourceMetadata() {
    return {
      resource: this.resourceUrl,
      authorization_servers: [this.config.publicUrl],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'Kommo MCP',
    };
  }

  authorizationServerMetadata() {
    const base = this.config.publicUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: SUPPORTED_SCOPES,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  wwwAuthenticate(error?: 'invalid_token' | 'insufficient_scope'): string {
    const parts = [
      `resource_metadata="${this.resourceMetadataUrl}"`,
      `scope="${SUPPORTED_SCOPES.join(' ')}"`,
    ];
    if (error) parts.push(`error="${error}"`);
    return `Bearer ${parts.join(', ')}`;
  }

  /** Validates an MCP access token; returns AuthInfo carrying the staff principal. */
  authenticate(token: string | undefined): AuthInfo | undefined {
    const claims = this.signer.verify(token, 'access');
    if (!claims || claims.aud !== this.resourceUrl || typeof claims.sub !== 'string') {
      return undefined;
    }
    const member = this.staff.get(claims.sub);
    if (!member) return undefined;
    const scopes = String(claims.scope ?? '')
      .split(' ')
      .filter((scope) => scope === SCOPE_READ || (scope === SCOPE_WRITE && member.canWrite));
    const principal: StaffPrincipal = {
      email: member.email,
      agentName: member.agentName,
      kommoToken: member.kommoToken,
      canWrite: scopes.includes(SCOPE_WRITE),
      clientId: String(claims.cid),
    };
    return {
      token: token!,
      clientId: principal.clientId,
      scopes,
      expiresAt: claims.exp,
      resource: new URL(this.resourceUrl),
      extra: { principal },
    };
  }

  private async resolveClient(clientId: string): Promise<ClientRecord | undefined> {
    if (clientId.startsWith('https://')) return this.resolveMetadataDocument(clientId);
    const claims = this.signer.verify(clientId, 'client');
    if (!claims || !Array.isArray(claims.ru)) return undefined;
    return {
      clientId,
      clientName: typeof claims.name === 'string' ? claims.name : 'MCP client',
      redirectUris: claims.ru.filter((uri): uri is string => typeof uri === 'string'),
    };
  }

  private async resolveMetadataDocument(clientId: string): Promise<ClientRecord | undefined> {
    const url = parseUrl(clientId);
    // Only fetch from explicitly allowed hosts: avoids SSRF and limits egress.
    if (!url || url.protocol !== 'https:' || !this.config.cimdHosts.includes(url.hostname)) {
      return undefined;
    }
    const cached = this.cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.record;
    try {
      const response = await this.fetchImpl(clientId, {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return undefined;
      const text = await response.text();
      if (text.length > 16_384) return undefined;
      const doc = JSON.parse(text) as Record<string, unknown>;
      if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return undefined;
      const record: ClientRecord = {
        clientId,
        clientName: typeof doc.client_name === 'string' ? doc.client_name : url.hostname,
        redirectUris: doc.redirect_uris.filter((uri): uri is string => typeof uri === 'string'),
      };
      this.cimdCache.set(clientId, { record, expiresAt: Date.now() + 10 * 60_000 });
      return record;
    } catch {
      return undefined;
    }
  }

  register(body: Record<string, unknown>) {
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > 10 ||
      !redirectUris.every((uri) => typeof uri === 'string' && this.redirectAllowedByPolicy(uri))
    ) {
      return {
        status: 400,
        body: {
          error: 'invalid_redirect_uri',
          error_description:
            'redirect_uris must be loopback, the Claude callback or listed in MCP_OAUTH_REDIRECT_URIS',
        },
      };
    }
    const method = body.token_endpoint_auth_method ?? 'none';
    if (method !== 'none') {
      return {
        status: 400,
        body: {
          error: 'invalid_client_metadata',
          error_description: 'only public clients (none) are supported',
        },
      };
    }
    const name =
      typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'MCP client';
    const clientId = this.signer.sign('client', 365 * 86400, { ru: redirectUris, name });
    this.log({ event: 'oauth_client_registered', client_name: name, redirect_uris: redirectUris });
    return {
      status: 201,
      body: {
        client_id: clientId,
        client_id_issued_at: nowSeconds(),
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
    };
  }

  private requestedScopes(scope: unknown): string[] | undefined {
    if (scope === undefined || scope === '') return [...SUPPORTED_SCOPES];
    if (typeof scope !== 'string') return undefined;
    const scopes = [...new Set(scope.split(' ').filter(Boolean))];
    return scopes.every((entry) => SUPPORTED_SCOPES.includes(entry)) ? scopes : undefined;
  }

  async authorize(req: Request, res: Response): Promise<void> {
    const q = req.query;
    const clientId = first(q.client_id);
    const redirectUri = first(q.redirect_uri);
    const client = clientId ? await this.resolveClient(clientId) : undefined;
    // Until client and redirect are validated, errors must not redirect anywhere.
    if (
      !client ||
      !redirectUri ||
      !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri)) ||
      !this.redirectAllowedByPolicy(redirectUri)
    ) {
      noStore(res).status(400).type('text/plain').send('Invalid client_id or redirect_uri.');
      return;
    }
    const state = first(q.state);
    const fail = (error: string, description: string) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      target.searchParams.set('error_description', description);
      if (state) target.searchParams.set('state', state);
      target.searchParams.set('iss', this.config.publicUrl);
      res.redirect(302, target.toString());
    };
    if (first(q.response_type) !== 'code') return fail('unsupported_response_type', 'code only');
    const challenge = first(q.code_challenge);
    if (!challenge || first(q.code_challenge_method) !== 'S256' || !/^[\w-]{43}$/.test(challenge)) {
      return fail('invalid_request', 'PKCE with S256 is required');
    }
    const scopes = this.requestedScopes(first(q.scope));
    if (!scopes) return fail('invalid_scope', 'unsupported scope');
    const resource = first(q.resource);
    if (resource !== undefined && resource !== this.resourceUrl) {
      return fail('invalid_target', 'unknown resource');
    }
    const nonce = randomId();
    const loginState = this.signer.sign('login_state', 600, {
      cid: client.clientId,
      ru: redirectUri,
      cc: challenge,
      st: state,
      sc: scopes,
      nonce,
    });
    const google = new URL(GOOGLE_AUTHORIZE);
    google.searchParams.set('client_id', this.config.googleClientId);
    google.searchParams.set('redirect_uri', `${this.config.publicUrl}/oauth/google/callback`);
    google.searchParams.set('response_type', 'code');
    google.searchParams.set('scope', 'openid email profile');
    google.searchParams.set('state', loginState);
    google.searchParams.set('nonce', nonce);
    google.searchParams.set('prompt', 'select_account');
    // hd is only a UI hint; the hd claim is verified after login.
    if (this.config.allowedDomains.length === 1) {
      google.searchParams.set('hd', this.config.allowedDomains[0]);
    }
    res.redirect(302, google.toString());
  }

  private async exchangeGoogleCode(code: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.fetchImpl(this.config.googleTokenEndpoint ?? GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: this.config.googleClientId,
        client_secret: this.config.googleClientSecret,
        redirect_uri: `${this.config.publicUrl}/oauth/google/callback`,
        grant_type: 'authorization_code',
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { id_token?: unknown };
    if (typeof body.id_token !== 'string') return undefined;
    // The ID token comes straight from Google's token endpoint over TLS, which
    // OIDC Core §3.1.3.7 accepts in lieu of signature validation. Claims are
    // still validated below.
    const payload = body.id_token.split('.')[1];
    if (!payload) return undefined;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  }

  async googleCallback(req: Request, res: Response): Promise<void> {
    const login = this.signer.verify(first(req.query.state), 'login_state');
    if (!login || !this.replay.consume(String(login.jti), login.exp)) {
      noStore(res).status(400).type('text/plain').send('Login session expired. Start again.');
      return;
    }
    const redirectUri = String(login.ru);
    const fail = (error: string, description: string) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      target.searchParams.set('error_description', description);
      if (typeof login.st === 'string') target.searchParams.set('state', login.st);
      target.searchParams.set('iss', this.config.publicUrl);
      res.redirect(302, target.toString());
    };
    const code = first(req.query.code);
    if (!code) return fail('access_denied', 'Google login was cancelled');
    let idToken: Record<string, unknown> | undefined;
    try {
      idToken = await this.exchangeGoogleCode(code);
    } catch {
      idToken = undefined;
    }
    const email = typeof idToken?.email === 'string' ? idToken.email.toLowerCase() : '';
    const domain = email.split('@')[1] ?? '';
    const valid =
      idToken &&
      GOOGLE_ISSUERS.has(String(idToken.iss)) &&
      idToken.aud === this.config.googleClientId &&
      typeof idToken.exp === 'number' &&
      idToken.exp > nowSeconds() &&
      idToken.nonce === login.nonce &&
      idToken.email_verified === true &&
      typeof idToken.hd === 'string' &&
      this.config.allowedDomains.includes(idToken.hd.toLowerCase()) &&
      this.config.allowedDomains.includes(domain);
    if (!valid) {
      this.log({ event: 'oauth_login_rejected', reason: 'google_identity', email: email || null });
      return fail('access_denied', 'A Google Workspace account of the company is required');
    }
    const member = this.staff.get(email);
    if (!member) {
      this.log({ event: 'oauth_login_rejected', reason: 'not_in_staff_registry', email });
      return fail('access_denied', 'This account is not registered for Kommo MCP access');
    }
    const scopes = (login.sc as string[]).filter(
      (scope) => scope !== SCOPE_WRITE || member.canWrite,
    );
    const authCode = this.signer.sign('code', 60, {
      cid: login.cid,
      ru: redirectUri,
      cc: login.cc,
      sub: member.email,
      sc: scopes,
    });
    this.log({ event: 'oauth_login', email: member.email, client_id_hint: hint(login.cid) });
    const target = new URL(redirectUri);
    target.searchParams.set('code', authCode);
    if (typeof login.st === 'string') target.searchParams.set('state', login.st);
    target.searchParams.set('iss', this.config.publicUrl);
    res.redirect(302, target.toString());
  }

  private issueTokens(member: StaffMember, clientId: string, scopes: string[], sessionExp: number) {
    const now = nowSeconds();
    const accessTtl = Math.min(this.config.accessTokenTtlSeconds, sessionExp - now);
    const accessToken = this.signer.sign('access', accessTtl, {
      aud: this.resourceUrl,
      iss: this.config.publicUrl,
      sub: member.email,
      cid: clientId,
      scope: scopes.join(' '),
    });
    const refreshToken = this.signer.sign('refresh', sessionExp - now, {
      aud: this.resourceUrl,
      sub: member.email,
      cid: clientId,
      sc: scopes,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    };
  }

  token(body: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
    const invalidGrant = (description: string) => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: description },
    });
    const grantType = body.grant_type;
    const clientId = typeof body.client_id === 'string' ? body.client_id : undefined;
    if (!clientId) {
      return {
        status: 401,
        body: { error: 'invalid_client', error_description: 'client_id required' },
      };
    }
    const resource = body.resource;
    if (resource !== undefined && resource !== this.resourceUrl) {
      return {
        status: 400,
        body: { error: 'invalid_target', error_description: 'unknown resource' },
      };
    }

    if (grantType === 'authorization_code') {
      const claims = this.signer.verify(
        typeof body.code === 'string' ? body.code : undefined,
        'code',
      );
      if (!claims || !this.replay.consume(String(claims.jti), claims.exp)) {
        return invalidGrant('code invalid, expired or already used');
      }
      if (claims.cid !== clientId) return invalidGrant('code was issued to another client');
      if (typeof body.redirect_uri !== 'string' || body.redirect_uri !== claims.ru) {
        return invalidGrant('redirect_uri mismatch');
      }
      if (typeof body.code_verifier !== 'string' || pkceS256(body.code_verifier) !== claims.cc) {
        return invalidGrant('PKCE verification failed');
      }
      const member = this.staff.get(String(claims.sub));
      if (!member) return invalidGrant('account no longer authorized');
      const scopes = (claims.sc as string[]).filter((s) => s !== SCOPE_WRITE || member.canWrite);
      return {
        status: 200,
        body: this.issueTokens(
          member,
          clientId,
          scopes,
          nowSeconds() + this.config.sessionTtlSeconds,
        ),
      };
    }

    if (grantType === 'refresh_token') {
      const claims = this.signer.verify(
        typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
        'refresh',
      );
      if (!claims || claims.aud !== this.resourceUrl) return invalidGrant('refresh token invalid');
      if (claims.cid !== clientId)
        return invalidGrant('refresh token was issued to another client');
      // Rotation: each refresh token is single-use within this process.
      if (!this.replay.consume(String(claims.jti), claims.exp)) {
        this.log({ event: 'oauth_refresh_reuse', email: claims.sub });
        return invalidGrant('refresh token already used');
      }
      const member = this.staff.get(String(claims.sub));
      if (!member) return invalidGrant('account no longer authorized');
      let scopes = (claims.sc as string[]).filter((s) => s !== SCOPE_WRITE || member.canWrite);
      if (typeof body.scope === 'string' && body.scope) {
        const narrowed = body.scope.split(' ');
        if (!narrowed.every((s) => scopes.includes(s))) {
          return {
            status: 400,
            body: { error: 'invalid_scope', error_description: 'scope exceeds grant' },
          };
        }
        scopes = narrowed;
      }
      if (claims.exp - nowSeconds() < 30) return invalidGrant('session expired, log in again');
      // The session never extends past the original login + MCP_OAUTH_SESSION_TTL.
      return { status: 200, body: this.issueTokens(member, clientId, scopes, claims.exp) };
    }

    return { status: 400, body: { error: 'unsupported_grant_type' } };
  }

  router(): Router {
    const router = express.Router();
    const parsers = [
      express.urlencoded({ extended: false, limit: '16kb' }),
      express.json({ limit: '16kb' }),
    ];
    const prm = (_req: Request, res: Response) => res.json(this.protectedResourceMetadata());
    router.get('/.well-known/oauth-protected-resource', prm);
    router.get('/.well-known/oauth-protected-resource/mcp', prm);
    router.get('/.well-known/oauth-authorization-server', (_req, res) =>
      res.json(this.authorizationServerMetadata()),
    );
    router.post('/oauth/register', ...parsers, (req, res) => {
      const result = this.register((req.body ?? {}) as Record<string, unknown>);
      noStore(res).status(result.status).json(result.body);
    });
    router.get('/oauth/authorize', (req, res, next) => {
      this.authorize(req, res).catch(next);
    });
    router.get('/oauth/google/callback', (req, res, next) => {
      this.googleCallback(req, res).catch(next);
    });
    router.post('/oauth/token', ...parsers, (req, res) => {
      const result = this.token((req.body ?? {}) as Record<string, unknown>);
      noStore(res).status(result.status).json(result.body);
    });
    return router;
  }
}

/** A short, non-reversible label for a client id, for logs. */
function hint(clientId: unknown): string {
  const value = String(clientId);
  return value.startsWith('https://') ? value : `dcr:${value.slice(-8)}`;
}
