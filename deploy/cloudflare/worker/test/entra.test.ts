import { describe, expect, it } from "vitest";
import {
  authorizeUrl,
  decodeIdToken,
  ENTRA_SCOPES,
  entraConfig,
  EntraTokenError,
  exchangeCode,
  pkceChallenge,
  randomToken,
  refreshTokens,
  signedInUser,
} from "../src/entra";

const TENANT = "00000000-0000-0000-0000-00000000000a";
const CLIENT = "00000000-0000-0000-0000-00000000000b";
const config = { tenantId: TENANT, clientId: CLIENT, clientSecret: "client-secret-value" };
const env = {
  ENTRA_TENANT_ID: TENANT,
  ENTRA_CLIENT_ID: CLIENT,
  ENTRA_CLIENT_SECRET: "client-secret-value",
  ALLOWED_EMAIL_DAVID: "Owner@Example.com",
};
const NOW = 1_800_000_000_000;

function b64url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function idToken(claims: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "RS256" }))}.${b64url(JSON.stringify(claims))}.sig`;
}

function goodClaims(extra: Record<string, unknown> = {}) {
  return {
    tid: TENANT,
    aud: CLIENT,
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    nonce: "the-nonce",
    exp: NOW / 1000 + 600,
    preferred_username: "owner@example.com",
    ...extra,
  };
}

describe("entraConfig", () => {
  it("needs all three registration values", () => {
    expect(entraConfig(env)).toEqual(config);
    expect(entraConfig({ ...env, ENTRA_CLIENT_SECRET: "" })).toBeNull();
    expect(entraConfig({})).toBeNull();
  });
});

describe("PKCE and the sign-in address", () => {
  it("computes the RFC 7636 S256 challenge", async () => {
    // The example from RFC 7636, appendix B.
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("asks Microsoft for the code flow with PKCE, nonce and the read-only file scopes", () => {
    const url = new URL(
      authorizeUrl(config, {
        state: "s",
        codeChallenge: "c",
        redirectUri: "https://gw.example/callback",
        nonce: "n",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`,
    );
    const q = url.searchParams;
    expect(q.get("client_id")).toBe(CLIENT);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("redirect_uri")).toBe("https://gw.example/callback");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("nonce")).toBe("n");
    expect(q.get("state")).toBe("s");
    expect(q.get("scope")).toBe(ENTRA_SCOPES.join(" "));
    expect(q.get("scope")).toContain("Files.Read.All");
    expect(q.get("scope")).not.toMatch(/ReadWrite/);
    expect(url.toString()).not.toContain("client-secret-value");
  });
});

describe("token calls", () => {
  it("exchanges a code and keeps the tokens and expiry", async () => {
    let sent = "";
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      sent = String(init?.body);
      return Response.json({
        access_token: "at",
        refresh_token: "rt",
        expires_in: 3600,
        id_token: "it",
      });
    };
    const tokens = await exchangeCode(
      config,
      { code: "the-code", verifier: "v", redirectUri: "https://gw.example/callback" },
      fetchImpl,
      NOW,
    );
    expect(tokens).toEqual({ accessToken: "at", refreshToken: "rt", expiresAt: NOW + 3_600_000, idToken: "it" });
    const form = new URLSearchParams(sent);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code_verifier")).toBe("v");
    expect(form.get("client_secret")).toBe("client-secret-value");
  });

  it("reports only the error code when Microsoft refuses", async () => {
    const fetchImpl = async () =>
      Response.json({ error: "invalid_grant", error_description: "AADSTS secret detail" }, { status: 400 });
    const error = await refreshTokens(config, "rt", fetchImpl, NOW).catch((e) => e);
    expect(error).toBeInstanceOf(EntraTokenError);
    expect(error.code).toBe("invalid_grant");
    expect(error.message).not.toContain("AADSTS");
  });
});

describe("signedInUser", () => {
  it("maps an allowed address in our tenant to its user, ignoring case", () => {
    expect(decodeIdToken(idToken(goodClaims()))?.tid).toBe(TENANT);
    expect(signedInUser(idToken(goodClaims()), config, env, "the-nonce", NOW)).toBe("david");
    expect(
      signedInUser(
        idToken(goodClaims({ preferred_username: "x@example.com", email: "OWNER@example.com" })),
        config,
        env,
        "the-nonce",
        NOW,
      ),
    ).toBe("david");
  });

  it("refuses anyone else, another tenant or client, a wrong nonce, or an expired token", () => {
    const check = (claims: Record<string, unknown>, nonce = "the-nonce") =>
      signedInUser(idToken(goodClaims(claims)), config, env, nonce, NOW);
    expect(check({ preferred_username: "someone@example.com" })).toBeNull();
    expect(check({ tid: "other-tenant" })).toBeNull();
    expect(check({ aud: "other-client" })).toBeNull();
    expect(check({ iss: "https://evil.example/v2.0" })).toBeNull();
    expect(check({}, "other-nonce")).toBeNull();
    expect(check({ exp: NOW / 1000 - 1 })).toBeNull();
    expect(signedInUser(undefined, config, env, "the-nonce", NOW)).toBeNull();
    expect(signedInUser("not-a-jwt", config, env, "the-nonce", NOW)).toBeNull();
  });

  it("maps a second user's address to that user only", () => {
    const both = { ...env, ALLOWED_EMAIL_JOHN: "Second@Example.com" };
    const as = (address: string, e: typeof env = both) =>
      signedInUser(idToken(goodClaims({ preferred_username: address })), config, e, "the-nonce", NOW);
    expect(as("second@example.com")).toBe("john");
    expect(as("owner@example.com")).toBe("david");
    expect(as("third@example.com")).toBeNull();
    // Without John's secret, his address is refused like anyone else's.
    expect(as("second@example.com", env)).toBeNull();
  });

  it("refuses everyone when no allowed address is set", () => {
    const { ALLOWED_EMAIL_DAVID: _unused, ...noAllowList } = env;
    expect(signedInUser(idToken(goodClaims()), config, noAllowList, "the-nonce", NOW)).toBeNull();
  });
});
