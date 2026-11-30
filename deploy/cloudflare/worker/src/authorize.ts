// The gateway's own sign-in pages: everything outside /mcp and the OAuth
// provider's endpoints. Flow (the library's docs/upstream-sign-in.md):
//
//   GET  /authorize  a client (Claude, ChatGPT) asks; we show a consent page
//   POST /authorize  the user allows; we send them to Microsoft to sign in
//   GET  /callback   Microsoft sends them back; we check who it is against the
//                    allow list and finish, storing their Graph tokens
//
// Only type imports from the OAuth package, so this file runs in Node tests.

import type {
  AuthorizationErrorCode,
  AuthRequest,
  ConsentDescription,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import {
  authorizeUrl,
  type EntraEnv,
  type EntraTokens,
  entraConfig,
  EntraTokenError,
  exchangeCode,
  pkceChallenge,
  randomToken,
  signedInUser,
} from "./entra";

export const AUTHORIZE_PATH = "/authorize";
export const CALLBACK_PATH = "/callback";

/** What the provider keeps in the grant (encrypted): the Graph refresh token lives here only. */
export interface GrantProps {
  userId: string;
  graphRefreshToken?: string;
  graphAccessToken?: string;
  graphExpiresAt?: number;
}

/** Saved between POST /authorize and /callback, encrypted by the library. */
interface UpstreamData {
  verifier: string;
  nonce: string;
}

export type ConsentHelpers = Pick<
  OAuthHelpers,
  | "parseAuthRequest"
  | "describeConsent"
  | "beginConsent"
  | "approveConsent"
  | "denyConsent"
  | "beginUpstream"
  | "finishUpstream"
  | "completeAuthorization"
>;

export interface AuthorizeEnv extends EntraEnv {
  OAUTH_PROVIDER: ConsentHelpers;
}

export interface AuthorizeDeps {
  /** The library's authorizationErrorRedirect (index.ts passes it in). */
  errorRedirect(
    request: Pick<AuthRequest, "redirectUri" | "state">,
    code: AuthorizationErrorCode,
    description?: string,
  ): string;
  exchange?: typeof exchangeCode;
  now?: () => number;
  log?: (line: string) => void;
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escape(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5">` +
      `${body}</body></html>`,
    { status, headers },
  );
}

function message(title: string, text: string, status: number): Response {
  return page(title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`, status);
}

/** The consent page. Everything from the client is escaped: it chose those strings. */
export function consentPage(details: ConsentDescription, handle: string): string {
  const name = escape(details.clientName || "An app");
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting it.</p>"
    : "";
  return (
    `<h1>Allow ${name} to use your reMarkable?</h1>` +
    `<p>${origin} Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>` +
    loopback +
    `<p>It will be able to read your reMarkable library, make library changes (add, rename, move, ` +
    `trash), and send PDFs from your OneDrive and SharePoint to the tablet. ` +
    `Next you sign in with Microsoft 365.</p>` +
    `<p>Scopes: ${details.scope.map((scope) => `<code>${escape(scope)}</code>`).join(", ")}</p>` +
    `<form method="post" action="${AUTHORIZE_PATH}">` +
    `<input type="hidden" name="handle" value="${escape(handle)}">` +
    `<p><button name="decision" value="approve">Allow and sign in</button> ` +
    `<button name="decision" value="deny">Deny</button></p></form>`
  );
}

function isNamedError(error: unknown, name: string): error is Error & Record<string, unknown> {
  return error instanceof Error && error.name === name;
}

/** Initial props for a new grant, from Microsoft's token response. */
export function grantPropsFrom(userId: string, tokens: EntraTokens): GrantProps {
  return {
    userId,
    graphRefreshToken: tokens.refreshToken,
    graphAccessToken: tokens.accessToken,
    graphExpiresAt: tokens.expiresAt,
  };
}

export async function handleAuthorize(
  request: Request,
  env: AuthorizeEnv,
  deps: AuthorizeDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const oauth = env.OAUTH_PROVIDER;
  const log = deps.log ?? ((line: string) => console.log(line));

  if (url.pathname !== AUTHORIZE_PATH && url.pathname !== CALLBACK_PATH) {
    return new Response("Not found", { status: 404 });
  }
  const config = entraConfig(env);
  if (!config) {
    return message("Sign-in is not set up", "The Microsoft 365 sign-in is not configured yet.", 503);
  }
  const redirectUri = `${url.origin}${CALLBACK_PATH}`;

  try {
    if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return page("Connect your reMarkable", consentPage(details, consent.handle), 200, consent.headers);
    }

    if (url.pathname === AUTHORIZE_PATH && request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const data: UpstreamData = { verifier: randomToken(), nonce: randomToken() };
      const { state, headers } = await oauth.beginUpstream(approved.request, {
        data,
        headers: approved.headers,
      });
      headers.set(
        "Location",
        authorizeUrl(config, {
          state,
          codeChallenge: await pkceChallenge(data.verifier),
          redirectUri,
          nonce: data.nonce,
        }),
      );
      return new Response(null, { status: 302, headers });
    }

    if (url.pathname === CALLBACK_PATH && request.method === "GET") {
      const { request: original, data, headers } =
        await oauth.finishUpstream<UpstreamData>(request);
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) {
        headers.set("Location", deps.errorRedirect(original, "access_denied"));
        return new Response(null, { status: 302, headers });
      }

      let tokens: EntraTokens;
      try {
        tokens = await (deps.exchange ?? exchangeCode)(config, {
          code,
          verifier: data.verifier,
          redirectUri,
        });
      } catch (error) {
        if (!(error instanceof EntraTokenError)) throw error;
        log(`sign-in failed: microsoft ${error.status} ${error.code}`);
        headers.set(
          "Location",
          deps.errorRedirect(original, "server_error", "Microsoft sign-in did not complete"),
        );
        return new Response(null, { status: 302, headers });
      }

      const now = (deps.now ?? Date.now)();
      const userId = signedInUser(tokens.idToken, config, env, data.nonce, now);
      if (!userId) {
        log("sign-in refused: account not on the allow list");
        headers.set(
          "Location",
          deps.errorRedirect(original, "access_denied", "This Microsoft account is not allowed"),
        );
        return new Response(null, { status: 302, headers });
      }

      const { redirectTo } = await oauth.completeAuthorization({
        request: original,
        userId,
        metadata: {},
        scope: original.scope,
        props: grantPropsFrom(userId, tokens),
      });
      log(`sign-in ok user=${userId}`);
      headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers });
    }

    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    if (isNamedError(error, "AuthorizationError") && typeof error.redirectTo === "string") {
      return Response.redirect(error.redirectTo, 302);
    }
    if (isNamedError(error, "AuthorizationError")) {
      const text =
        typeof error.description === "string" ? error.description : "The request is not valid.";
      return message("Could not continue", `${text} Start connecting again from the app.`, 400);
    }
    if (isNamedError(error, "CimdFetchError")) {
      return message("Could not continue", "This app could not be verified.", 400);
    }
    throw error;
  }
}
