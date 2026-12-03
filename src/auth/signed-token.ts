import crypto from 'node:crypto';

/**
 * Minimal HS256 JWT implementation on top of node:crypto, so the OAuth layer
 * adds no third-party dependency. Tokens are only ever minted and verified by
 * this server, so a symmetric key is sufficient.
 */

export type TokenType = 'access' | 'refresh' | 'code' | 'login_state' | 'client';

export interface SignedClaims {
  typ: TokenType;
  iat: number;
  exp: number;
  jti: string;
  [claim: string]: unknown;
}

const HEADER = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function hmac(key: Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function randomId(bytes = 18): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export class TokenSigner {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (Buffer.byteLength(secret) < 32) {
      throw new Error('MCP_OAUTH_SIGNING_SECRET must be at least 32 bytes');
    }
    // Domain-separate the signing key from the raw configured secret.
    this.key = hmac(Buffer.from(secret), 'kommo-mcp/oauth/v1');
  }

  sign(typ: TokenType, ttlSeconds: number, claims: Record<string, unknown>): string {
    const iat = nowSeconds();
    const payload: SignedClaims = { ...claims, typ, iat, exp: iat + ttlSeconds, jti: randomId() };
    const body = `${HEADER}.${base64url(JSON.stringify(payload))}`;
    return `${body}.${hmac(this.key, body).toString('base64url')}`;
  }

  /** Returns the claims when signature, type and expiry are valid; otherwise undefined. */
  verify(token: string | undefined, typ: TokenType): SignedClaims | undefined {
    if (!token || token.length > 8192) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== HEADER) return undefined;
    const expected = hmac(this.key, `${parts[0]}.${parts[1]}`);
    let actual: Buffer;
    try {
      actual = Buffer.from(parts[2], 'base64url');
    } catch {
      return undefined;
    }
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      return undefined;
    }
    let claims: SignedClaims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as SignedClaims;
    } catch {
      return undefined;
    }
    if (claims.typ !== typ || typeof claims.exp !== 'number' || claims.exp <= nowSeconds()) {
      return undefined;
    }
    return claims;
  }
}

/** One-time-use registry for codes and rotated refresh tokens (per process). */
export class ReplayGuard {
  private readonly seen = new Map<string, number>();

  /** Returns false when the id was already consumed. */
  consume(jti: string, exp: number): boolean {
    const now = nowSeconds();
    for (const [id, expiry] of this.seen) if (expiry <= now) this.seen.delete(id);
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, exp);
    return true;
  }

  has(jti: string): boolean {
    return this.seen.has(jti);
  }
}

export function pkceS256(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}
