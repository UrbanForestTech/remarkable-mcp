// Keeping the Microsoft Graph token current. The OAuth provider calls this
// whenever it issues an access token to Claude or ChatGPT: once when the
// sign-in code is exchanged, and again on every refresh.
//
// The grant keeps only the Graph refresh token; each access token carries
// only a Graph access token, and lives no longer than that Graph token does.
// So the container always receives a Graph token that is still valid.
//
// Only type imports from the OAuth package, so this file runs in Node tests.

import type {
  TokenExchangeCallbackOptions,
  TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import type { GrantProps } from "./authorize";
import { type EntraEnv, entraConfig, EntraTokenError, refreshTokens } from "./entra";
import type { GatewayProps } from "./gateway";

/** The provider's normal access-token lifetime (seconds). */
export const ACCESS_TOKEN_TTL = 3600;
/** End each access token this long before its Graph token expires (seconds). */
export const GRAPH_TTL_MARGIN = 300;

export interface TokenDeps {
  /** Builds the library's OAuthError (index.ts passes it in). */
  oauthError(code: "invalid_grant" | "temporarily_unavailable", description: string): Error;
  refresh?: typeof refreshTokens;
  now?: () => number;
  log?: (line: string) => void;
}

/** Seconds an access token may live, given when its Graph token expires. */
export function accessTtlFor(graphExpiresAt: number | undefined, now: number): number {
  if (!graphExpiresAt) return ACCESS_TOKEN_TTL;
  const graphSeconds = Math.floor((graphExpiresAt - now) / 1000) - GRAPH_TTL_MARGIN;
  return Math.max(60, Math.min(ACCESS_TOKEN_TTL, graphSeconds));
}

function accessProps(userId: string, token?: string, expiresAt?: number): GatewayProps {
  return token ? { userId, graphAccessToken: token, graphExpiresAt: expiresAt } : { userId };
}

export async function onTokenExchange(
  options: Pick<TokenExchangeCallbackOptions<EntraEnv>, "grantType" | "props" | "env">,
  deps: TokenDeps,
): Promise<TokenExchangeCallbackResult | undefined> {
  const props = (options.props ?? {}) as GrantProps;
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? ((line: string) => console.log(line));
  if (!props.userId) return undefined;

  if (options.grantType === "authorization_code") {
    // The sign-in just happened: the grant's props carry a fresh Graph token.
    return {
      newProps: { userId: props.userId, graphRefreshToken: props.graphRefreshToken },
      accessTokenProps: accessProps(props.userId, props.graphAccessToken, props.graphExpiresAt),
      accessTokenTTL: accessTtlFor(props.graphExpiresAt, now),
    };
  }

  if (options.grantType !== "refresh_token") return undefined;

  const config = entraConfig(options.env);
  if (!config || !props.graphRefreshToken) {
    // No Microsoft link (should not happen): reMarkable access only.
    return { accessTokenProps: accessProps(props.userId) };
  }

  try {
    const tokens = await (deps.refresh ?? refreshTokens)(config, props.graphRefreshToken);
    return {
      newProps: {
        userId: props.userId,
        graphRefreshToken: tokens.refreshToken ?? props.graphRefreshToken,
      },
      accessTokenProps: accessProps(props.userId, tokens.accessToken, tokens.expiresAt),
      accessTokenTTL: accessTtlFor(tokens.expiresAt, now),
    };
  } catch (error) {
    if (!(error instanceof EntraTokenError)) throw error;
    log(`graph refresh failed user=${props.userId}: ${error.status} ${error.code}`);
    if (error.code === "invalid_grant") {
      // The Microsoft sign-in is gone (revoked, password changed, account
      // disabled). Ending this grant makes the app ask the user to sign in again.
      throw deps.oauthError("invalid_grant", "The Microsoft 365 sign-in has expired");
    }
    throw deps.oauthError("temporarily_unavailable", "Microsoft 365 is not answering");
  }
}
