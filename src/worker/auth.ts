/**
 * STATELESS SESSION & OIDC RELYING PARTY AUTHENTICATION (@wesdizzle/app-kit/worker)
 *
 * Unifies stateless session verification, OIDC 1.0 Authorization Code + PKCE (`S256`),
 * `__Host-` cookie management (with rolling legacy cookie fallback), strict URL
 * `return_to` validation, Fetch Metadata + Origin CSRF protection, and CSP/HSTS
 * security headers.
 */

import {
  base64UrlDecode,
  base64UrlEncode,
  computePkceCodeChallenge,
  derToP1363,
  generatePkceChallenge,
  generateRandomBase64Url,
  generateRandomBytes,
  generateRandomToken,
  getCachedHmacKey,
  hmacSha256Bytes,
  hmacSha256Hex,
  resolveStrongSecret,
  sha256Base64Url,
  sha256Bytes,
  sha256Hex,
  timingSafeEqualBytes,
  timingSafeEqualStrings,
} from './crypto.js';

export {
  base64UrlDecode,
  base64UrlEncode,
  computePkceCodeChallenge,
  derToP1363,
  generatePkceChallenge,
  generateRandomBase64Url,
  generateRandomBytes,
  generateRandomToken,
  hmacSha256Bytes,
  hmacSha256Hex,
  resolveStrongSecret,
  sha256Base64Url,
  sha256Bytes,
  sha256Hex,
  timingSafeEqualBytes,
  timingSafeEqualStrings,
};

export const HOST_SESSION_COOKIE = '__Host-app_user_session';
export const SESSION_COOKIE = 'app_user_session';
export const LEGACY_SESSION_COOKIE = 'living_dex_session';
export const DEFAULT_SESSION_DAYS = 30;
export const SESSION_TTL_SECONDS = DEFAULT_SESSION_DAYS * 24 * 60 * 60;
export const DOWNSTREAM_SESSION_DAYS = 1;
export const DOWNSTREAM_SESSION_TTL_SECONDS =
  DOWNSTREAM_SESSION_DAYS * 24 * 60 * 60;

export const HOST_OIDC_STATE_COOKIE = '__Host-app_oidc_state';
export const OIDC_STATE_COOKIE = 'app_oidc_state';
export const LEGACY_OIDC_STATE_COOKIE = 'oidc_login_state';
export const OIDC_STATE_TTL_SECONDS = 600; // 10 minutes
export const OIDC_BACKCHANNEL_LOGOUT_EVENT =
  'http://schemas.openid.net/event/backchannel-logout';

export const KIT_DEGRADED_HEADER = 'X-Kit-Degraded';
export const KIT_SNAPSHOT_TIMESTAMP_HEADER = 'X-Kit-Snapshot-Timestamp';

const D1_QUOTA_OR_READ_ERROR_RE =
  /d1_error|exceeded|quota|too many requests|overloaded|sqlite_busy|database is locked|no such table|maximum.*rows/i;

/**
 * Returns true when an error thrown during a D1 operation indicates quota
 * exhaustion, transient D1 unavailability, or an uninitialized/locked DB read.
 */
export function isD1QuotaOrReadError(err: unknown): boolean {
  if (!err) return false;
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && !seen.has(current); depth++) {
    seen.add(current);
    if (typeof current === 'string') {
      if (D1_QUOTA_OR_READ_ERROR_RE.test(current)) return true;
      break;
    }
    if (current instanceof Error) {
      if (D1_QUOTA_OR_READ_ERROR_RE.test(current.message || '')) return true;
      if (D1_QUOTA_OR_READ_ERROR_RE.test(current.name || '')) return true;
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    if (typeof current === 'object') {
      const rec = current as { message?: unknown; cause?: unknown };
      if (
        typeof rec.message === 'string' &&
        D1_QUOTA_OR_READ_ERROR_RE.test(rec.message)
      ) {
        return true;
      }
      current = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export type UserRole = 'admin' | 'user';

export interface SessionUser {
  id: number;
  username: string;
  role: UserRole;
  homeRegion?: string;
  iat?: number;
  iatMs?: number;
}

interface SessionPayload {
  uid: number;
  un?: string;
  usr?: string;
  r?: UserRole;
  rol?: UserRole;
  hr?: string;
  iat?: number;
  iatMs?: number;
  exp: number;
}

export interface OidcStatePayload {
  state: string;
  codeVerifier: string;
  nonce: string;
  redirectUri?: string;
  returnTo?: string;
  silent?: boolean;
  exp: number;
}

export interface OidcIdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  nonce?: string;
  token_use?: string;
  preferred_username?: string;
  name?: string | null;
  email?: string | null;
  email_verified?: boolean;
  role?: UserRole;
}

export interface OidcLogoutTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  iat: number;
  exp: number;
  jti: string;
  events: Record<string, Record<string, unknown>>;
  sid?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function signSession(
  user: SessionUser,
  secret: string,
  days: number = DEFAULT_SESSION_DAYS,
  nowMs: number = Date.now(),
): Promise<string> {
  if (!secret) throw new Error('SESSION_SECRET is not configured.');
  const issuedMs = Math.floor(nowMs);
  const issuedSec = Math.floor(issuedMs / 1000);
  const payload: SessionPayload = {
    uid: user.id,
    un: user.username,
    r: user.role,
    ...(user.homeRegion ? { hr: user.homeRegion } : {}),
    iat: issuedSec,
    iatMs: issuedMs,
    exp: issuedSec + Math.round(days * 86400),
  };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign(
    'HMAC',
    await getCachedHmacKey(`session:${secret}`),
    encoder.encode(body),
  );
  return `${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifySession(
  token: string | null | undefined,
  secret: string | undefined,
  nowMs: number = Date.now(),
): Promise<SessionUser | null> {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;

  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    return null;
  }

  try {
    // Verify domain-separated key first, with fallback to v1 unprefixed secret
    // so rolling upgrades preserve existing active sessions seamlessly.
    let valid = await crypto.subtle.verify(
      'HMAC',
      await getCachedHmacKey(`session:${secret}`),
      sigBytes as unknown as BufferSource,
      encoder.encode(body),
    );
    if (!valid) {
      valid = await crypto.subtle.verify(
        'HMAC',
        await getCachedHmacKey(secret),
        sigBytes as unknown as BufferSource,
        encoder.encode(body),
      );
    }
    if (!valid) return null;

    const payload = JSON.parse(
      decoder.decode(base64UrlDecode(body)),
    ) as SessionPayload;
    const username = payload.un ?? payload.usr;
    const role = payload.r ?? payload.rol;
    if (
      typeof payload.uid !== 'number' ||
      payload.uid <= 0 ||
      typeof username !== 'string' ||
      !username ||
      (role !== 'admin' && role !== 'user') ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (payload.exp < Math.floor(nowMs / 1000)) return null;

    const iat =
      typeof payload.iat === 'number' && Number.isFinite(payload.iat)
        ? payload.iat
        : undefined;
    const iatMs =
      typeof payload.iatMs === 'number' && Number.isFinite(payload.iatMs)
        ? payload.iatMs
        : iat !== undefined
          ? iat * 1000
          : undefined;

    const result: SessionUser = {
      id: payload.uid,
      username,
      role,
    };
    if (typeof payload.hr === 'string' && payload.hr) {
      result.homeRegion = payload.hr;
    }
    if (iat !== undefined) {
      result.iat = iat;
    }
    if (iatMs !== undefined) {
      result.iatMs = iatMs;
    }
    return result;
  } catch {
    return null;
  }
}

export async function signOidcStateCookie(
  payload: Omit<OidcStatePayload, 'exp'> & { exp?: number },
  secret: string,
  ttlSeconds: number = OIDC_STATE_TTL_SECONDS,
  nowMs: number = Date.now(),
): Promise<string> {
  if (!secret) throw new Error('SESSION_SECRET is not configured.');
  const fullPayload: OidcStatePayload = {
    ...payload,
    exp:
      typeof payload.exp === 'number'
        ? payload.exp
        : Math.floor(nowMs / 1000) + ttlSeconds,
  };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(fullPayload)));
  const sig = await crypto.subtle.sign(
    'HMAC',
    await getCachedHmacKey(`oidc_state:${secret}`),
    encoder.encode(body),
  );
  return `${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export const signOidcState = signOidcStateCookie;

export async function verifyOidcStateCookie(
  token: string | null | undefined,
  secret: string | undefined,
  nowMs: number = Date.now(),
): Promise<OidcStatePayload | null> {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;

  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    return null;
  }

  try {
    const valid = await crypto.subtle.verify(
      'HMAC',
      await getCachedHmacKey(`oidc_state:${secret}`),
      sigBytes as unknown as BufferSource,
      encoder.encode(body),
    );
    if (!valid) return null;

    const payload = JSON.parse(
      decoder.decode(base64UrlDecode(body)),
    ) as OidcStatePayload;
    if (
      typeof payload.state !== 'string' ||
      !payload.state ||
      typeof payload.codeVerifier !== 'string' ||
      !payload.codeVerifier ||
      typeof payload.nonce !== 'string' ||
      !payload.nonce ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (payload.exp < Math.floor(nowMs / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export const verifyOidcState = verifyOidcStateCookie;

interface CachedJwksEntry {
  alg: 'ES256' | 'RS256';
  key: CryptoKey;
}

const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 60 * 1000;

let oidcJwksCache: {
  issuer: string;
  keys: Map<string, CachedJwksEntry>;
  fetchedAt: number;
  expiresAt: number;
} | null = null;

export function resetOidcJwksCache(): void {
  oidcJwksCache = null;
}

async function getOidcSigningKey(
  issuer: string,
  kid: string | undefined,
  alg: 'ES256' | 'RS256',
  fetchFn: typeof fetch,
  nowMs: number,
): Promise<CachedJwksEntry | null> {
  const normalizedIssuer = issuer.replace(/\/+$/, '');
  const lookupKey = kid || `__default_${alg}`;

  const cacheHitSameIssuer =
    oidcJwksCache !== null &&
    oidcJwksCache.issuer === normalizedIssuer &&
    oidcJwksCache.expiresAt >= nowMs;

  if (cacheHitSameIssuer) {
    const match =
      oidcJwksCache!.keys.get(lookupKey) ||
      (!kid && oidcJwksCache!.keys.size === 1
        ? Array.from(oidcJwksCache!.keys.values())[0]
        : undefined);
    if (match && match.alg === alg) {
      return match;
    }
    if (nowMs - oidcJwksCache!.fetchedAt < JWKS_REFETCH_COOLDOWN_MS) {
      return null;
    }
  }

  const res = await fetchFn(`${normalizedIssuer}/.well-known/jwks.json`);
  if (!res.ok) return null;
  const data = (await res.json()) as {
    keys?: (JsonWebKey & { kid?: string; alg?: string; use?: string })[];
  };

  const keys = new Map<string, CachedJwksEntry>();
  for (const jwk of data.keys || []) {
    if (jwk.use && jwk.use !== 'sig') continue;
    try {
      if (jwk.kty === 'EC' && (!jwk.crv || jwk.crv === 'P-256')) {
        const key = await crypto.subtle.importKey(
          'jwk',
          { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        );
        const entry: CachedJwksEntry = { alg: 'ES256', key };
        keys.set(jwk.kid || '__default_ES256', entry);
      } else if (jwk.kty === 'RSA' && jwk.n && jwk.e) {
        const key = await crypto.subtle.importKey(
          'jwk',
          { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        );
        const entry: CachedJwksEntry = { alg: 'RS256', key };
        keys.set(jwk.kid || '__default_RS256', entry);
      }
    } catch {
      // Skip unsupported key entries
    }
  }

  oidcJwksCache = {
    issuer: normalizedIssuer,
    keys,
    fetchedAt: nowMs,
    expiresAt: nowMs + JWKS_CACHE_TTL_MS,
  };

  const resolved =
    keys.get(lookupKey) ||
    (!kid && keys.size === 1 ? Array.from(keys.values())[0] : undefined);
  return resolved && resolved.alg === alg ? resolved : null;
}

export interface VerifyOidcIdTokenOptions {
  issuer: string;
  clientId: string;
  expectedNonce?: string | null;
  fetchFn?: typeof fetch;
  nowMs?: number;
}

export interface VerifyOidcLogoutTokenOptions {
  issuer: string;
  clientId: string;
  fetchFn?: typeof fetch;
  nowMs?: number;
  clockSkewSeconds?: number;
}

interface VerifiedJwtParts {
  typ: string | undefined;
  payload: Record<string, unknown>;
  nowMs: number;
  nowSec: number;
}

async function verifyOidcJwksJwtCore(
  token: string | null | undefined,
  opts: {
    issuer: string;
    clientId: string;
    fetchFn?: typeof fetch;
    nowMs?: number;
  },
): Promise<VerifiedJwtParts | null> {
  if (!token || !opts.issuer || !opts.clientId) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  const header = JSON.parse(decoder.decode(base64UrlDecode(headerB64))) as {
    alg?: string;
    kid?: string;
    typ?: string;
  };
  if (header.alg !== 'ES256' && header.alg !== 'RS256') return null;

  const typLower =
    typeof header.typ === 'string' ? header.typ.toLowerCase() : undefined;
  if (typLower === 'at+jwt') return null;

  const nowMs = opts.nowMs ?? Date.now();
  const normalizedIssuer = opts.issuer.trim().replace(/\/+$/, '');
  const signingKey = await getOidcSigningKey(
    normalizedIssuer,
    header.kid,
    header.alg,
    opts.fetchFn ?? fetch,
    nowMs,
  );
  if (!signingKey) return null;

  const rawSig = base64UrlDecode(sigB64);
  const sigBytes = header.alg === 'ES256' ? derToP1363(rawSig) : rawSig;
  const verifyParams: EcdsaParams | AlgorithmIdentifier =
    header.alg === 'ES256'
      ? { name: 'ECDSA', hash: 'SHA-256' }
      : { name: 'RSASSA-PKCS1-v1_5' };

  const isValid = await crypto.subtle.verify(
    verifyParams,
    signingKey.key,
    sigBytes as unknown as BufferSource,
    encoder.encode(`${headerB64}.${payloadB64}`),
  );
  if (!isValid) return null;

  const payload = JSON.parse(
    decoder.decode(base64UrlDecode(payloadB64)),
  ) as Record<string, unknown>;

  if (
    !payload ||
    typeof payload['sub'] !== 'string' ||
    !payload['sub'].trim() ||
    typeof payload['iss'] !== 'string'
  ) {
    return null;
  }

  // Prevent RFC 9068 / OAuth2 access_token substitution
  if (payload['token_use'] !== undefined && payload['token_use'] !== 'id') {
    return null;
  }

  if (payload['iss'].replace(/\/+$/, '') !== normalizedIssuer) {
    return null;
  }

  const rawAud = payload['aud'];
  const audList = Array.isArray(rawAud)
    ? rawAud
    : typeof rawAud === 'string' && rawAud
      ? [rawAud]
      : [];
  if (!audList.includes(opts.clientId)) {
    return null;
  }

  return {
    typ: typLower,
    payload,
    nowMs,
    nowSec: Math.floor(nowMs / 1000),
  };
}

/**
 * Cryptographically verifies an OIDC ID Token (ES256 or RS256) against the
 * provider's `.well-known/jwks.json` endpoint and validates standard OIDC claims,
 * explicitly rejecting OAuth2 `at+jwt` / `token_use: "access"` and `logout+jwt` tokens.
 */
export async function verifyOidcIdToken(
  idToken: string | null | undefined,
  opts: VerifyOidcIdTokenOptions,
): Promise<OidcIdTokenClaims | null> {
  try {
    const core = await verifyOidcJwksJwtCore(idToken, opts);
    if (!core || core.typ === 'logout+jwt') return null;

    const payload = core.payload as unknown as OidcIdTokenClaims;
    if (
      typeof payload.exp !== 'number' ||
      payload.exp <= core.nowSec ||
      (typeof payload.nbf === 'number' && payload.nbf > core.nowSec + 60)
    ) {
      return null;
    }

    if (opts.expectedNonce !== undefined && opts.expectedNonce !== null) {
      if (
        typeof payload.nonce !== 'string' ||
        !timingSafeEqualStrings(payload.nonce, opts.expectedNonce)
      ) {
        return null;
      }
    }

    return {
      ...payload,
      email_verified: payload.email_verified === true,
    };
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Cryptographically verifies an OIDC Back-Channel Logout 1.0 `logout_token` JWT
 * against the provider's `.well-known/jwks.json` endpoint and enforces §2.6
 * validation rules (including rejecting any token carrying a `nonce` claim).
 */
export async function verifyOidcLogoutToken(
  logoutToken: string | null | undefined,
  opts: VerifyOidcLogoutTokenOptions,
): Promise<OidcLogoutTokenClaims | null> {
  try {
    const core = await verifyOidcJwksJwtCore(logoutToken, opts);
    if (!core) return null;

    if (
      core.typ !== undefined &&
      core.typ !== 'logout+jwt' &&
      core.typ !== 'jwt'
    ) {
      return null;
    }

    const p = core.payload;
    // OIDC Back-Channel Logout 1.0 §2.6: logout_token MUST NOT contain a nonce claim
    if ('nonce' in p && p['nonce'] !== undefined) {
      return null;
    }

    if (typeof p['jti'] !== 'string' || !p['jti'].trim()) {
      return null;
    }

    const events = p['events'];
    if (!isPlainRecord(events)) {
      return null;
    }
    const backchannelEvent = events[OIDC_BACKCHANNEL_LOGOUT_EVENT];
    if (!isPlainRecord(backchannelEvent)) {
      return null;
    }

    const iat = p['iat'];
    const exp = p['exp'];
    const skew = Math.max(0, Math.min(300, opts.clockSkewSeconds ?? 60));
    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      typeof exp !== 'number' ||
      !Number.isFinite(exp)
    ) {
      return null;
    }
    if (iat > core.nowSec + skew) return null;
    if (exp < core.nowSec - skew) return null;
    if (exp - iat > 600 || exp < iat) return null;

    return p as unknown as OidcLogoutTokenClaims;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function isLoopbackRequest(input: Request | URL): boolean {
  try {
    const url = input instanceof URL ? input : new URL(input.url);
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isSecureOrigin(input: Request | URL): boolean {
  try {
    const url = input instanceof URL ? input : new URL(input.url);
    return url.protocol === 'https:' && !isLoopbackRequest(url);
  } catch {
    return false;
  }
}

export function getSessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export function getOidcStateCookieName(secure: boolean): string {
  return secure ? HOST_OIDC_STATE_COOKIE : OIDC_STATE_COOKIE;
}

export function readSessionCookie(
  cookies: Record<string, string>,
): string | null {
  return (
    cookies[HOST_SESSION_COOKIE] ||
    cookies[SESSION_COOKIE] ||
    cookies[LEGACY_SESSION_COOKIE] ||
    null
  );
}

export function readOidcStateCookie(
  cookies: Record<string, string>,
): string | null {
  return (
    cookies[HOST_OIDC_STATE_COOKIE] ||
    cookies[OIDC_STATE_COOKIE] ||
    cookies[LEGACY_OIDC_STATE_COOKIE] ||
    null
  );
}

export function serializeSessionCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds = SESSION_TTL_SECONDS,
): string {
  const name = getSessionCookieName(secure);
  const parts = [
    `${name}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function serializeClearSessionCookies(secure: boolean): string[] {
  const headers: string[] = [];
  if (secure) {
    headers.push(
      `${HOST_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    );
  }
  const secFlag = secure ? '; Secure' : '';
  headers.push(
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secFlag}`,
    `${LEGACY_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secFlag}`,
  );
  return headers;
}

export function serializeOidcStateCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds = OIDC_STATE_TTL_SECONDS,
): string {
  const name = getOidcStateCookieName(secure);
  const parts = [
    `${name}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function serializeClearOidcStateCookies(secure: boolean): string[] {
  const headers: string[] = [];
  if (secure) {
    headers.push(
      `${HOST_OIDC_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    );
  }
  const secFlag = secure ? '; Secure' : '';
  headers.push(
    `${OIDC_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secFlag}`,
    `${LEGACY_OIDC_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secFlag}`,
  );
  return headers;
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strictly validates an internal post-login `return_to` path against open-redirect
 * vectors, including WHATWG URL backslash authority normalization (`/\evil.com`),
 * protocol-relative paths (`//evil.com`), and ASCII control characters.
 */
export function sanitizeReturnToPath(
  raw: string | null | undefined,
  baseOrigin = 'https://app.local',
  defaultPath = '/',
): string {
  if (!raw || typeof raw !== 'string') return defaultPath;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasAsciiControlChars(trimmed) ||
    /^\/%5c/i.test(trimmed)
  ) {
    return defaultPath;
  }

  try {
    const base = new URL(baseOrigin);
    const parsed = new URL(trimmed, base.origin);
    if (
      parsed.origin !== base.origin ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\')
    ) {
      return defaultPath;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return defaultPath;
  }
}

export interface SameOriginMutationOptions {
  allowedOrigins?: readonly string[];
}

/**
 * Validates that state-mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`)
 * originate from the exact same origin (or an explicit `allowedOrigins` list),
 * blocking cross-site AND sibling-subdomain (`Sec-Fetch-Site: same-site`) CSRF
 * as well as `Origin: null` sandboxed submissions.
 */
export function isCrossOriginMutatingRequest(
  request: Request,
  url: URL,
  options?: SameOriginMutationOptions,
): boolean {
  const method = request.method.toUpperCase();
  if (
    method !== 'POST' &&
    method !== 'PUT' &&
    method !== 'PATCH' &&
    method !== 'DELETE'
  ) {
    return false;
  }

  const allowed = new Set<string>([
    url.origin,
    ...(options?.allowedOrigins ?? []),
  ]);
  const originHeader = request.headers.get('Origin');

  if (originHeader !== null) {
    return !allowed.has(originHeader);
  }

  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    return true;
  }

  const refererHeader = request.headers.get('Referer');
  if (refererHeader !== null) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      return !allowed.has(refOrigin);
    } catch {
      return true;
    }
  }

  return false;
}

export function validateSameOriginMutation(
  request: Request,
  url: URL,
  options?: SameOriginMutationOptions,
): boolean {
  return !isCrossOriginMutatingRequest(request, url, options);
}

export interface CspOptions {
  scriptSrc?: string;
  styleSrc?: string;
  fontSrc?: string;
  imgSrc?: string;
  mediaSrc?: string;
  connectSrc?: string;
  frameSrc?: string;
  workerSrc?: string;
}

export function buildCspHeader(options: CspOptions = {}): string {
  const directives = [
    "default-src 'self'",
    `script-src ${options.scriptSrc ?? "'self'"}`,
    `style-src ${options.styleSrc ?? "'self' 'unsafe-inline' https://fonts.googleapis.com"}`,
    `font-src ${options.fontSrc ?? "'self' https://fonts.gstatic.com data:"}`,
    `img-src ${options.imgSrc ?? "'self' https: data: blob:"}`,
    `connect-src ${options.connectSrc ?? "'self' https:"}`,
    `worker-src ${options.workerSrc ?? "'self' blob:"}`,
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ];
  if (options.mediaSrc) {
    directives.push(`media-src ${options.mediaSrc}`);
  }
  if (options.frameSrc) {
    directives.push(`frame-src ${options.frameSrc}`);
  }
  return directives.join('; ');
}

export const DEFAULT_HTML_CSP = buildCspHeader();

export const DEFAULT_PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=()';

export interface SecurityHeadersOptions {
  htmlCsp?: string;
  includeHsts?: boolean;
}

export function withSecurityHeaders(
  response: Response,
  htmlCspOrOptions: string | SecurityHeadersOptions = DEFAULT_HTML_CSP,
): Response {
  const opts: SecurityHeadersOptions =
    typeof htmlCspOrOptions === 'string'
      ? { htmlCsp: htmlCspOrOptions }
      : htmlCspOrOptions;
  const htmlCsp = opts.htmlCsp ?? DEFAULT_HTML_CSP;
  const includeHsts = opts.includeHsts ?? true;

  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!headers.has('Permissions-Policy')) {
    headers.set('Permissions-Policy', DEFAULT_PERMISSIONS_POLICY);
  }
  if (includeHsts && !headers.has('Strict-Transport-Security')) {
    headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
  const contentType = headers.get('Content-Type') || '';
  if (
    contentType.includes('text/html') &&
    !headers.has('Content-Security-Policy')
  ) {
    headers.set('Content-Security-Policy', htmlCsp);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
