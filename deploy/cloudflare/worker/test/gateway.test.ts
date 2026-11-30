import { describe, expect, it } from "vitest";
import {
  checkTemporaryToken,
  constantTimeEqual,
  CONTAINER_HOST,
  forwardToContainer,
  GRAPH_HEADER,
  toContainerRequest,
  usableGraphToken,
  USER_HEADER,
} from "../src/gateway";

const TOKEN = "test-gateway-token";
const GRAPH = "graph-access-token-value";

function mcpRequest(headers: Record<string, string> = {}, path = "/mcp"): Request {
  return new Request(`https://remarkable-mcp.example.workers.dev${path}?x=1`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
}

function recordingDeps(clockStart = 1000) {
  const seen: { userId: string; request: Request }[] = [];
  const lines: string[] = [];
  let clock = clockStart;
  return {
    seen,
    lines,
    deps: {
      stubFor: (userId: string) => ({
        fetch: async (request: Request) => {
          seen.push({ userId, request });
          clock += 42;
          return new Response("ok", { status: 200 });
        },
      }),
      now: () => clock,
      log: (line: string) => lines.push(line),
    },
  };
}

describe("constantTimeEqual", () => {
  it("matches equal strings and rejects different ones", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });
});

describe("checkTemporaryToken", () => {
  it("accepts the configured token", () => {
    expect(checkTemporaryToken(TOKEN, TOKEN)).toBe("david");
    expect(checkTemporaryToken(` ${TOKEN} `, TOKEN)).toBe("david");
  });

  it("rejects a wrong token, and everything when the secret is unset", () => {
    expect(checkTemporaryToken("nope", TOKEN)).toBeNull();
    expect(checkTemporaryToken("", undefined)).toBeNull();
    expect(checkTemporaryToken(TOKEN, undefined)).toBeNull();
    expect(checkTemporaryToken("", "")).toBeNull();
  });
});

describe("toContainerRequest", () => {
  it("keeps path, query, method and body, and rewrites host and credentials", async () => {
    const original = mcpRequest({
      authorization: `Bearer ${TOKEN}`,
      origin: "https://evil.example",
      cookie: "a=b",
      [USER_HEADER]: "someone-else",
    });
    const forwarded = toContainerRequest(original, "david");
    const url = new URL(forwarded.url);
    expect(url.protocol).toBe("http:");
    expect(url.host).toBe(CONTAINER_HOST);
    expect(url.pathname).toBe("/mcp");
    expect(url.search).toBe("?x=1");
    expect(forwarded.method).toBe("POST");
    expect(forwarded.headers.get("authorization")).toBeNull();
    expect(forwarded.headers.get("origin")).toBeNull();
    expect(forwarded.headers.get("cookie")).toBeNull();
    expect(forwarded.headers.get(USER_HEADER)).toBe("david");
    expect(forwarded.headers.get("content-type")).toBe("application/json");
    expect(await forwarded.json()).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
  });

  it("drops a Graph token sent by the client and sets only the gateway's", () => {
    const original = mcpRequest({ [GRAPH_HEADER]: "forged" });
    expect(toContainerRequest(original, "david").headers.get(GRAPH_HEADER)).toBeNull();
    expect(toContainerRequest(mcpRequest({ [GRAPH_HEADER]: "forged" }), "david", GRAPH)
      .headers.get(GRAPH_HEADER)).toBe(GRAPH);
  });
});

describe("usableGraphToken", () => {
  it("forwards a token with more than a minute left, and nothing otherwise", () => {
    expect(usableGraphToken({ userId: "david", graphAccessToken: GRAPH, graphExpiresAt: 200_000 }, 100_000)).toBe(GRAPH);
    expect(usableGraphToken({ userId: "david", graphAccessToken: GRAPH, graphExpiresAt: 130_000 }, 100_000)).toBeUndefined();
    expect(usableGraphToken({ userId: "david" }, 100_000)).toBeUndefined();
  });
});

describe("forwardToContainer", () => {
  it("returns 404 off the MCP path without calling the container", async () => {
    const { deps, seen } = recordingDeps();
    const response = await forwardToContainer(mcpRequest({}, "/"), { userId: "david" }, deps);
    expect(response.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it("refuses a user who is not configured", async () => {
    const { deps, seen } = recordingDeps();
    const response = await forwardToContainer(mcpRequest(), { userId: "mallory" }, deps);
    expect(response.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("forwards to that user's container with the Graph token and logs timing only", async () => {
    const { deps, seen, lines } = recordingDeps(1000);
    const response = await forwardToContainer(
      mcpRequest({ authorization: "Bearer oauth-access-token" }),
      { userId: "david", graphAccessToken: GRAPH, graphExpiresAt: 10_000_000 },
      deps,
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].userId).toBe("david");
    expect(seen[0].request.headers.get(GRAPH_HEADER)).toBe(GRAPH);
    expect(seen[0].request.headers.get("authorization")).toBeNull();
    expect(lines).toEqual(["mcp POST user=david status=200 ms=42 graph=yes"]);
    expect(lines.join("\n")).not.toContain(GRAPH);
  });

  it("forwards without a Graph token for the temporary password", async () => {
    const { deps, seen, lines } = recordingDeps();
    await forwardToContainer(mcpRequest(), { userId: "david" }, deps);
    expect(seen[0].request.headers.get(GRAPH_HEADER)).toBeNull();
    expect(lines[0]).toContain("graph=no");
  });

  it("returns 502 when the container cannot be reached", async () => {
    const lines: string[] = [];
    const response = await forwardToContainer(mcpRequest(), { userId: "david" }, {
      stubFor: () => ({
        fetch: async () => {
          throw new Error("container did not start");
        },
      }),
      log: (line: string) => lines.push(line),
    });
    expect(response.status).toBe(502);
    expect(lines.some((line) => line.includes("status=502"))).toBe(true);
  });
});
