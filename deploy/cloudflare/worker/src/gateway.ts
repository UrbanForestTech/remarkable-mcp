// The gateway's request handling, kept free of Cloudflare-only imports so it
// can be tested in plain Node. index.ts wires it to the OAuth provider and the
// real container binding.
//
// Build step 4: callers arrive with an OAuth access token (Microsoft 365
// sign-in, see authorize.ts). The OAuth provider checks the token and hands us
// its props: whose container to use, and that user's current Microsoft Graph
// token. Until build step 5, the temporary GATEWAY_TOKEN is still accepted for
// the verification script (checkTemporaryToken); it carries no Graph token.

/** Header the gateway uses to tell the container class whose instance this is. */
export const USER_HEADER = "x-remarkable-gateway-user";

/**
 * Header carrying the signed-in user's Microsoft Graph access token to the
 * container (deploy/cloudflare/m365_upload.py). Only the gateway sets it:
 * any copy a client sends is removed first.
 */
export const GRAPH_HEADER = "x-remarkable-graph-token";

/** The Host the Python server accepts (deploy/cloudflare/serve.py). */
export const CONTAINER_HOST = "container";

/** Path the MCP server serves Streamable HTTP on. */
export const MCP_PATH = "/mcp";

/**
 * Users allowed in phase 1. For each: the secret holding the reMarkable token,
 * and the secret holding the Microsoft 365 sign-in address that maps to this
 * user (kept out of the public repository).
 */
export const USERS: Record<string, { tokenSecret: string; emailSecret: string }> = {
  david: { tokenSecret: "REMARKABLE_TOKEN_DAVID", emailSecret: "ALLOWED_EMAIL_DAVID" },
};

/** The user the temporary single bearer token stands for. */
export const TEMPORARY_TOKEN_USER = "david";

/** A Graph token this close to expiry is not forwarded (milliseconds). */
export const GRAPH_EXPIRY_MARGIN_MS = 60_000;

/** What the OAuth provider stores with an access token (encrypted at rest). */
export interface GatewayProps {
  userId: string;
  graphAccessToken?: string;
  /** Epoch milliseconds. */
  graphExpiresAt?: number;
}

/** Something that can forward a request to one user's container. */
export interface ContainerStub {
  fetch(request: Request): Promise<Response>;
}

export interface GatewayDeps {
  stubFor(userId: string): ContainerStub;
  now?: () => number;
  log?: (line: string) => void;
}

/** Compare two strings in time that depends only on their lengths. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/**
 * The temporary bearer token (until build step 5): returns the user it stands
 * for, or null. An unset or empty secret accepts nothing.
 */
export function checkTemporaryToken(token: string, expected: string | undefined): string | null {
  if (!expected) return null;
  return constantTimeEqual(token.trim(), expected) ? TEMPORARY_TOKEN_USER : null;
}

/**
 * Build the request the container sees: same path, query, method and body;
 * Host "container"; no Origin; no credentials meant for the gateway; the
 * user's Graph token only when the gateway itself supplies one.
 */
export function toContainerRequest(
  request: Request,
  userId: string,
  graphToken?: string,
): Request {
  const url = new URL(request.url);
  url.protocol = "http:";
  url.host = CONTAINER_HOST;
  const forwarded = new Request(url.toString(), request);
  forwarded.headers.delete("authorization");
  forwarded.headers.delete("cookie");
  forwarded.headers.delete("origin");
  forwarded.headers.delete("host");
  forwarded.headers.delete(GRAPH_HEADER);
  forwarded.headers.set(USER_HEADER, userId);
  if (graphToken) forwarded.headers.set(GRAPH_HEADER, graphToken);
  return forwarded;
}

/** The Graph token to forward, or undefined when there is none or it is about to expire. */
export function usableGraphToken(props: GatewayProps, now: number): string | undefined {
  if (!props.graphAccessToken || !props.graphExpiresAt) return undefined;
  return props.graphExpiresAt - now > GRAPH_EXPIRY_MARGIN_MS ? props.graphAccessToken : undefined;
}

/** Forward an authenticated MCP request to the user's container. */
export async function forwardToContainer(
  request: Request,
  props: GatewayProps,
  deps: GatewayDeps,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== MCP_PATH && !url.pathname.startsWith(`${MCP_PATH}/`)) {
    return new Response("Not found", { status: 404 });
  }

  const userId = props?.userId;
  if (!userId || !(userId in USERS)) return new Response("Forbidden", { status: 403 });

  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const started = now();
  const graphToken = usableGraphToken(props, started);
  let status = 502;
  try {
    const response = await deps
      .stubFor(userId)
      .fetch(toContainerRequest(request, userId, graphToken));
    status = response.status;
    return response;
  } catch (error) {
    log(`gateway error user=${userId}: ${error instanceof Error ? error.message : "unknown"}`);
    return new Response("The reMarkable server did not respond", { status: 502 });
  } finally {
    // Timing for the cold-start test. Never log headers, bodies or tokens.
    log(
      `mcp ${request.method} user=${userId} status=${status} ms=${now() - started}` +
        ` graph=${graphToken ? "yes" : "no"}`,
    );
  }
}
