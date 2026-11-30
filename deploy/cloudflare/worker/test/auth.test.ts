import { describe, expect, it } from "vitest";
import { type AuthorizeEnv, consentPage, handleAuthorize } from "../src/authorize";
import { EntraTokenError } from "../src/entra";
import { accessTtlFor, onTokenExchange } from "../src/tokens";

const TENANT = "00000000-0000-0000-0000-00000000000a";
const CLIENT = "00000000-0000-0000-0000-00000000000b";
const NOW = 1_800_000_000_000;
const ORIGIN = "https://gw.example";

function b64url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function idToken(nonce: string, user = "owner@example.com"): string {
  const claims = {
    tid: TENANT,
    aud: CLIENT,
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    nonce,
    exp: NOW / 1000 + 600,
    preferred_username: user,
  };
  return `${b64url("{}")}.${b64url(JSON.stringify(claims))}.sig`;
}

const original = { redirectUri: "https://client.example/cb", state: "cs", scope: ["remarkable"] };

/** A stand-in for the library's helpers that records what the handler did. */
function fakeHelpers() {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string, value: unknown) => {
    (calls[name] ??= []).push(value);
  };
  const helpers = {
    parseAuthRequest: async () => original,
    describeConsent: async () => ({
      clientName: '<script>alert("x")</script>',
      redirectHost: "client.example",
      redirectIsLoopback: false,
      scope: ["remarkable"],
    }),
    beginConsent: async () => ({ handle: "h1", headers: new Headers({ "x-frame-options": "DENY" }) }),
    approveConsent: async (_req: Request, handle: string) => {
      record("approve", handle);
      return { request: original, headers: new Headers() };
    },
    denyConsent: async (_req: Request, handle: string) => {
      record("deny", handle);
      return { headers: new Headers({ Location: "https://client.example/cb?error=access_denied" }) };
    },
    beginUpstream: async (_req: unknown, options: { data: { verifier: string; nonce: string } }) => {
      record("upstream", options.data);
      return { state: "upstream-state", headers: new Headers() };
    },
    finishUpstream: async () => ({
      request: original,
      data: { verifier: "v", nonce: "the-nonce" },
      headers: new Headers(),
    }),
    completeAuthorization: async (options: unknown) => {
      record("complete", options);
      return { redirectTo: "https://client.example/cb?code=abc" };
    },
  };
  return { helpers, calls };
}

function makeEnv(helpers: unknown): AuthorizeEnv {
  return {
    ENTRA_TENANT_ID: TENANT,
    ENTRA_CLIENT_ID: CLIENT,
    ENTRA_CLIENT_SECRET: "client-secret-value",
    ALLOWED_EMAIL_DAVID: "owner@example.com",
    OAUTH_PROVIDER: helpers as AuthorizeEnv["OAUTH_PROVIDER"],
  };
}

const deps = (exchangeIdToken?: string, fail?: EntraTokenError) => ({
  errorRedirect: (_r: unknown, code: string) => `https://client.example/cb?error=${code}`,
  exchange: async () => {
    if (fail) throw fail;
    return { accessToken: "graph-at", refreshToken: "graph-rt", expiresAt: NOW + 3_600_000, idToken: exchangeIdToken };
  },
  now: () => NOW,
  log: () => {},
});

function form(fields: Record<string, string>): Request {
  return new Request(`${ORIGIN}/authorize`, { method: "POST", body: new URLSearchParams(fields) });
}

describe("the consent page", () => {
  it("escapes the client's name and shows where access goes", () => {
    const html = consentPage(
      {
        clientId: "client-1",
        clientName: '<b>"x"</b>',
        redirectUri: "http://127.0.0.1:3000/cb",
        redirectHost: "client.example",
        redirectIsLoopback: true,
        scope: ["remarkable"],
      },
      "h1",
    );
    expect(html).not.toContain("<b>");
    expect(html).toContain("client.example");
    expect(html).toContain("app on this computer");
    expect(html).toContain('value="h1"');
  });

  it("is served with the library's no-framing headers", async () => {
    const { helpers } = fakeHelpers();
    const response = await handleAuthorize(new Request(`${ORIGIN}/authorize?x=1`), makeEnv(helpers), deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).not.toContain("<script>");
  });
});

describe("handleAuthorize", () => {
  it("says sign-in is not set up when the Entra values are missing", async () => {
    const { helpers } = fakeHelpers();
    const env = { ...makeEnv(helpers), ENTRA_CLIENT_SECRET: undefined };
    const response = await handleAuthorize(new Request(`${ORIGIN}/authorize`), env, deps());
    expect(response.status).toBe(503);
  });

  it("returns 404 for other paths", async () => {
    const { helpers } = fakeHelpers();
    const response = await handleAuthorize(new Request(`${ORIGIN}/`), makeEnv(helpers), deps());
    expect(response.status).toBe(404);
  });

  it("sends Deny back to the client", async () => {
    const { helpers, calls } = fakeHelpers();
    const response = await handleAuthorize(form({ handle: "h1", decision: "deny" }), makeEnv(helpers), deps());
    expect(response.status).toBe(302);
    expect(calls.deny).toEqual(["h1"]);
    expect(calls.approve).toBeUndefined();
  });

  it("on Allow, sends the user to Microsoft with PKCE and a nonce", async () => {
    const { helpers, calls } = fakeHelpers();
    const response = await handleAuthorize(form({ handle: "h1", decision: "approve" }), makeEnv(helpers), deps());
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.host).toBe("login.microsoftonline.com");
    expect(location.searchParams.get("state")).toBe("upstream-state");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    const data = calls.upstream?.[0] as { verifier: string; nonce: string };
    expect(location.searchParams.get("nonce")).toBe(data.nonce);
    expect(location.searchParams.get("code_challenge")).not.toBe(data.verifier);
  });

  it("finishes for the allowed account and stores the Graph tokens in the grant", async () => {
    const { helpers, calls } = fakeHelpers();
    const response = await handleAuthorize(
      new Request(`${ORIGIN}/callback?code=c&state=upstream-state`),
      makeEnv(helpers),
      deps(idToken("the-nonce")),
    );
    expect(response.headers.get("Location")).toBe("https://client.example/cb?code=abc");
    const done = calls.complete?.[0] as { userId: string; props: Record<string, unknown> };
    expect(done.userId).toBe("david");
    expect(done.props).toEqual({
      userId: "david",
      graphRefreshToken: "graph-rt",
      graphAccessToken: "graph-at",
      graphExpiresAt: NOW + 3_600_000,
    });
  });

  it("refuses another account, a replayed nonce, or Microsoft's error, without completing", async () => {
    for (const [request, d] of [
      [new Request(`${ORIGIN}/callback?code=c`), deps(idToken("the-nonce", "someone@example.com"))],
      [new Request(`${ORIGIN}/callback?code=c`), deps(idToken("other-nonce"))],
      [new Request(`${ORIGIN}/callback?error=access_denied`), deps(idToken("the-nonce"))],
      [new Request(`${ORIGIN}/callback?code=c`), deps(undefined, new EntraTokenError("invalid_grant", 400))],
    ] as const) {
      const { helpers, calls } = fakeHelpers();
      const response = await handleAuthorize(request, makeEnv(helpers), d);
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/error=/);
      expect(calls.complete).toBeUndefined();
    }
  });

  it("renders an expired or reused page locally and redirects a validated error", async () => {
    const { helpers } = fakeHelpers();
    const expired = Object.assign(new Error("expired"), { name: "AuthorizationError", description: "The page expired." });
    helpers.approveConsent = async () => {
      throw expired;
    };
    const local = await handleAuthorize(form({ handle: "h1", decision: "approve" }), makeEnv(helpers), deps());
    expect(local.status).toBe(400);
    expect(await local.text()).toContain("The page expired.");

    const redirecting = Object.assign(new Error("bad"), {
      name: "AuthorizationError",
      redirectTo: "https://client.example/cb?error=invalid_scope",
    });
    helpers.parseAuthRequest = async () => {
      throw redirecting;
    };
    const redirected = await handleAuthorize(new Request(`${ORIGIN}/authorize`), makeEnv(helpers), deps());
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("Location")).toContain("invalid_scope");
  });
});

describe("onTokenExchange", () => {
  const env = { ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: CLIENT, ENTRA_CLIENT_SECRET: "s" };
  const tokenDeps = (refresh?: () => Promise<unknown>) => ({
    oauthError: (code: string, description: string) => Object.assign(new Error(description), { code }),
    refresh: refresh as never,
    now: () => NOW,
    log: () => {},
  });

  it("keeps the refresh token in the grant and only the access token with the access token", async () => {
    const result = await onTokenExchange(
      {
        grantType: "authorization_code" as never,
        env,
        props: { userId: "david", graphRefreshToken: "rt", graphAccessToken: "at", graphExpiresAt: NOW + 3_600_000 },
      },
      tokenDeps(),
    );
    expect(result?.newProps).toEqual({ userId: "david", graphRefreshToken: "rt" });
    expect(result?.accessTokenProps).toEqual({ userId: "david", graphAccessToken: "at", graphExpiresAt: NOW + 3_600_000 });
    expect(result?.accessTokenTTL).toBe(3300);
  });

  it("refreshes the Graph token on every refresh and keeps the old refresh token if none comes back", async () => {
    const result = await onTokenExchange(
      { grantType: "refresh_token" as never, env, props: { userId: "david", graphRefreshToken: "old-rt" } },
      tokenDeps(async () => ({ accessToken: "new-at", expiresAt: NOW + 4_000_000 })),
    );
    expect(result?.newProps).toEqual({ userId: "david", graphRefreshToken: "old-rt" });
    expect(result?.accessTokenProps).toEqual({ userId: "david", graphAccessToken: "new-at", graphExpiresAt: NOW + 4_000_000 });
  });

  it("ends the grant when Microsoft says the sign-in is gone, and retries later otherwise", async () => {
    const gone = await onTokenExchange(
      { grantType: "refresh_token" as never, env, props: { userId: "david", graphRefreshToken: "rt" } },
      tokenDeps(async () => {
        throw new EntraTokenError("invalid_grant", 400);
      }),
    ).catch((e) => e);
    expect(gone.code).toBe("invalid_grant");

    const down = await onTokenExchange(
      { grantType: "refresh_token" as never, env, props: { userId: "david", graphRefreshToken: "rt" } },
      tokenDeps(async () => {
        throw new EntraTokenError("temporarily_unavailable", 503);
      }),
    ).catch((e) => e);
    expect(down.code).toBe("temporarily_unavailable");
  });

  it("limits each access token to its Graph token's lifetime", () => {
    expect(accessTtlFor(NOW + 3_600_000, NOW)).toBe(3300);
    expect(accessTtlFor(NOW + 10_000_000, NOW)).toBe(3600);
    expect(accessTtlFor(NOW + 1_000, NOW)).toBe(60);
    expect(accessTtlFor(undefined, NOW)).toBe(3600);
  });
});
