// Microsoft 365 (Entra ID) sign-in, as the upstream identity provider behind
// the gateway's own OAuth server. Plain fetch and Web Crypto only, so it runs
// in Workers and in Node tests.
//
// The app registration is the owner's (README.md, "Microsoft 365 sign-in").
// Its values arrive as Worker secrets: ENTRA_TENANT_ID, ENTRA_CLIENT_ID,
// ENTRA_CLIENT_SECRET, and one ALLOWED_EMAIL_<USER> per user.

import { USERS } from "./gateway";

/**
 * What the gateway asks Microsoft for: who the user is (openid, profile,
 * email), a refresh token (offline_access), and read-only access to the files
 * that user can already open in OneDrive and SharePoint (spec 2.4.1).
 */
export const ENTRA_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "https://graph.microsoft.com/Files.Read.All",
  "https://graph.microsoft.com/Sites.Read.All",
];

export interface EntraEnv {
  ENTRA_TENANT_ID?: string;
  ENTRA_CLIENT_ID?: string;
  ENTRA_CLIENT_SECRET?: string;
  [secret: `ALLOWED_EMAIL_${string}`]: string | undefined;
}

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

/** The three registration values, or null when any is missing. */
export function entraConfig(env: EntraEnv): EntraConfig | null {
  const tenantId = env.ENTRA_TENANT_ID?.trim();
  const clientId = env.ENTRA_CLIENT_ID?.trim();
  const clientSecret = env.ENTRA_CLIENT_SECRET?.trim();
  if (!tenantId || !clientId || !clientSecret) return null;
  return { tenantId, clientId, clientSecret };
}

function base(config: EntraConfig): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0`;
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random string for a PKCE verifier or a nonce (43+ characters). */
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** PKCE S256 challenge for a verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** The Microsoft sign-in page address. */
export function authorizeUrl(
  config: EntraConfig,
  options: { state: string; codeChallenge: string; redirectUri: string; nonce: string },
): string {
  const url = new URL(`${base(config)}/authorize`);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: options.redirectUri,
    scope: ENTRA_SCOPES.join(" "),
    state: options.state,
    nonce: options.nonce,
    code_challenge: options.codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return url.toString();
}

export interface EntraTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  idToken?: string;
}

/** A failed token call: `invalid_grant` means the sign-in is gone for good. */
export class EntraTokenError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`Microsoft token endpoint answered ${status} ${code}`);
    this.name = "EntraTokenError";
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function tokenCall(
  config: EntraConfig,
  form: Record<string, string>,
  fetchImpl: Fetch,
  now: number,
): Promise<EntraTokens> {
  const response = await fetchImpl(`${base(config)}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      scope: ENTRA_SCOPES.join(" "),
      ...form,
    }).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // Not JSON: treated as a failure below.
  }
  if (!response.ok || typeof body.access_token !== "string") {
    // Only the error code is kept: descriptions can echo request details.
    const code = typeof body.error === "string" ? body.error : "invalid_response";
    throw new EntraTokenError(code, response.status);
  }
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    idToken: typeof body.id_token === "string" ? body.id_token : undefined,
  };
}

/** Exchange the code Microsoft sent back to /callback. */
export function exchangeCode(
  config: EntraConfig,
  options: { code: string; verifier: string; redirectUri: string },
  fetchImpl: Fetch = fetch,
  now: number = Date.now(),
): Promise<EntraTokens> {
  return tokenCall(
    config,
    {
      grant_type: "authorization_code",
      code: options.code,
      code_verifier: options.verifier,
      redirect_uri: options.redirectUri,
    },
    fetchImpl,
    now,
  );
}

/** Get a fresh Graph access token (and usually a new refresh token). */
export function refreshTokens(
  config: EntraConfig,
  refreshToken: string,
  fetchImpl: Fetch = fetch,
  now: number = Date.now(),
): Promise<EntraTokens> {
  return tokenCall(
    config,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    fetchImpl,
    now,
  );
}

/** The claims of an ID token, unverified. See signedInUser for why that is enough here. */
export function decodeIdToken(idToken: string): Record<string, unknown> | null {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), (c) =>
        c.charCodeAt(0),
      ),
    );
    const claims = JSON.parse(json);
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Which gateway user this Microsoft sign-in is, or null.
 *
 * The ID token came straight from Microsoft's token endpoint over TLS in
 * exchange for our client secret, so its issuer is established without
 * checking its signature (OpenID Connect Core 1.0, section 3.1.3.7, item 6).
 * The other checks still apply: our tenant, our client, our nonce, not expired.
 * Then the address must equal one user's ALLOWED_EMAIL_<USER> secret.
 */
export function signedInUser(
  idToken: string | undefined,
  config: EntraConfig,
  env: EntraEnv,
  expectedNonce: string,
  now: number = Date.now(),
): string | null {
  if (!idToken) return null;
  const claims = decodeIdToken(idToken);
  if (!claims) return null;
  if (claims.tid !== config.tenantId) return null;
  if (claims.aud !== config.clientId) return null;
  if (claims.iss !== `https://login.microsoftonline.com/${config.tenantId}/v2.0`) return null;
  if (typeof claims.nonce !== "string" || claims.nonce !== expectedNonce) return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;

  const addresses = [claims.preferred_username, claims.email]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.trim().toLowerCase());
  for (const [userId, user] of Object.entries(USERS)) {
    const allowed = env[user.emailSecret as `ALLOWED_EMAIL_${string}`]?.trim().toLowerCase();
    if (allowed && addresses.includes(allowed)) return userId;
  }
  return null;
}
