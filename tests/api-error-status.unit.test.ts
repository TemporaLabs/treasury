/**
 * What the CLI says when the API's MCP endpoint answers badly: a rate limit, an outage, a protocol error, a timeout and
 * a refused connection must each read differently, so an operator can tell "wait" from "report it". A stand-in server on
 * this machine plays each bad answer over real HTTP, through the same client the commands use.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createMcpClient } from "@temporalabs/client/mcp";
import { vaultProducts } from "../src/earn/api.js";

let server: Server | undefined;
const close = () =>
  new Promise<void>((done) => {
    if (!server) return done();
    server.closeAllConnections();
    server.close(() => done());
    server = undefined;
  });
afterEach(close);

const listen = async (answer: (res: ServerResponse) => void): Promise<string> => {
  server = createServer((_req, res) => answer(res));
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
};

const reply = (status: number, type: string, body: string, headers: Record<string, string> = {}) => (res: ServerResponse) => {
  res.writeHead(status, { "content-type": type, ...headers });
  res.end(body);
};

const errorOf = async (url: string, timeoutMs = 5_000): Promise<string> => {
  try {
    await vaultProducts(createMcpClient({ url, timeoutMs }));
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the list was read; every case here must be refused");
};

describe("a bad answer from the API", () => {
  it.each([
    ["a 500 with a JSON body", reply(500, "application/json", '{"oops":true}'), "(HTTP 500)"],
    ["a 503 with an HTML page", reply(503, "text/html", "<h1>unavailable</h1>"), "(HTTP 503)"],
    ["a 429", reply(429, "text/html", "slow down", { "retry-after": "30" }), "(HTTP 429) Try again in 30 s."],
    ["a JSON-RPC protocol error", reply(200, "application/json", '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"no"}}'), "(HTTP 200)"],
  ])("%s names its HTTP status", async (_name, answer, expected) => {
    const message = await errorOf(await listen(answer));
    expect(message).toContain("unreadable_answer");
    expect(message).toContain(expected);
  });

  it("a server that never answers reads as a timeout", async () => {
    const message = await errorOf(await listen(() => undefined), 200);
    expect(message).toContain("network_error");
    expect(message).toContain("before the timeout");
    expect(message).not.toContain("HTTP");
  });

  it("a refused connection reads as refused, not as a timeout", async () => {
    const url = await listen(() => undefined);
    await close();
    const message = await errorOf(url);
    expect(message).toContain("the connection was refused");
    expect(message).not.toContain("timeout");
    expect(message).not.toContain("HTTP");
  });
});
