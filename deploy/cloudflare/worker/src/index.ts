// Gateway Worker: signs the caller in (OAuth, with Microsoft 365 behind it),
// then forwards the MCP request to that user's own remarkable-mcp container
// (one instance per user, by name).

import { Container, getContainer } from "@cloudflare/containers";
import OAuthProvider, {
  authorizationErrorRedirect,
  OAuthError,
} from "@cloudflare/workers-oauth-provider";
import { AUTHORIZE_PATH, handleAuthorize } from "./authorize";
import type { EntraEnv } from "./entra";
import {
  checkTemporaryToken,
  forwardToContainer,
  type GatewayProps,
  MCP_PATH,
  USER_HEADER,
  USERS,
} from "./gateway";
import { onTokenExchange } from "./tokens";

export interface Env extends EntraEnv {
  REMARKABLE: DurableObjectNamespace<RemarkableContainer>;
  /** The OAuth provider's storage (grants, clients, token hashes). */
  OAUTH_KV: KVNamespace;
  /** Temporary single bearer token, accepted until build step 5. */
  GATEWAY_TOKEN?: string;
  /** Per-user reMarkable tokens: REMARKABLE_TOKEN_<USER>, contents of ~/.rmapi. */
  [secret: `REMARKABLE_TOKEN_${string}`]: string | undefined;
}

export class RemarkableContainer extends Container<Env> {
  defaultPort = 8000;
  sleepAfter = "10m";

  override async fetch(request: Request): Promise<Response> {
    // Only the gateway below can reach this object, and it always sets the header.
    const userId = request.headers.get(USER_HEADER) ?? "";
    const user = USERS[userId];
    if (!user) return new Response("Unknown user", { status: 403 });

    const token = (this.env as unknown as Record<string, string | undefined>)[user.tokenSecret];
    if (!token) {
      return new Response(`Secret ${user.tokenSecret} is not set`, { status: 500 });
    }
    // Read when the container starts; a changed secret applies at the next start.
    // The Graph token is not here: it changes hourly, so it travels with each request.
    this.envVars = { REMARKABLE_TOKEN: token };

    const forwarded = new Request(request);
    forwarded.headers.delete(USER_HEADER);
    return super.fetch(forwarded);
  }
}

/** Scope every token carries. Phase 2 splits it into read and write. */
const SCOPE = "remarkable";

function buildProvider(origin: string): OAuthProvider<Env> {
  const resource = `${origin}${MCP_PATH}`;
  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: {
      fetch(request: Request, env: Env, ctx: ExecutionContext) {
        // ctx.props: what the OAuth provider stored with this access token.
        return forwardToContainer(request, ctx.props as GatewayProps, {
          stubFor: (userId) => getContainer(env.REMARKABLE, userId),
        });
      },
    },
    defaultHandler: {
      fetch(request: Request, env: Env) {
        return handleAuthorize(request, env as Env & { OAUTH_PROVIDER: never }, {
          errorRedirect: authorizationErrorRedirect,
        });
      },
    },
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: "/oauth/token",
    // Claude's "Register automatically" and ChatGPT's connector both use this.
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE, "offline_access"],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      resource_name: "reMarkable (Urban Forest)",
    },
    tokenExchangeCallback: (options) =>
      onTokenExchange(options, {
        oauthError: (code, description) =>
          new OAuthError(code, {
            description,
            statusCode: code === "invalid_grant" ? 400 : 503,
          }),
      }),
    // The temporary password from build step 3, for the verification script.
    // Not MCP-conformant (the library's docs say why); removed in build step 5.
    resolveExternalToken: async ({ token, env }) => {
      const userId = checkTemporaryToken(token, (env as Env).GATEWAY_TOKEN);
      if (!userId) return null;
      return { props: { userId } satisfies GatewayProps, audience: resource };
    },
    onError({ code, status, internal }) {
      // Codes and reasons only: never descriptions or headers, which may echo input.
      console.warn(`oauth error ${status} ${code} ${internal?.category}/${internal?.reason}`);
    },
  });
}

// One provider per public address. The address comes from the request: Cloudflare
// routes only the gateway's own hostnames here (workers.dev now; the custom
// domain at build step 5), and a token issued at one address is valid only there.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return Promise.resolve(new Response("https only", { status: 400 }));
    let provider = providers.get(url.origin);
    if (!provider) {
      provider = buildProvider(url.origin);
      providers.set(url.origin, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
