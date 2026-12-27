import path from "node:path";
import { pathToFileURL } from "node:url";

const sdkBase = pathToFileURL(
  path.join(process.cwd(), "apps/api/node_modules/@modelcontextprotocol/sdk/dist/esm"),
).href;
const { Client } = await import(`${sdkBase}/client/index.js`);
const { StreamableHTTPClientTransport } = await import(`${sdkBase}/client/streamableHttp.js`);
import { MCP_URL, API_URL } from "./lib.mjs";

export async function connectMcp(token, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers },
  });
  const client = new Client({ name: "twiggy-e2e-release-test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    async listTools() {
      return client.listTools();
    },
    async call(name, args = {}) {
      return client.callTool({ name, arguments: args });
    },
    async close() {
      try {
        await client.close();
      } catch {
        // stateless server has nothing to close
      }
    },
  };
}

export async function withMcp(token, fn, extraHeaders = {}) {
  const conn = await connectMcp(token, extraHeaders);
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

export function mcpStructured(result) {
  if (!result) return null;
  if (result.structuredContent) return result.structuredContent;
  const textPart = Array.isArray(result.content)
    ? result.content.find((p) => p.type === "text")
    : null;
  if (textPart?.text) {
    try {
      return JSON.parse(textPart.text);
    } catch {
      return null;
    }
  }
  return null;
}

export function mcpErrorCode(result) {
  const payload = mcpStructured(result);
  return payload?.error?.code ?? null;
}

export async function rawMcpPost(token, body, extraHeaders = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(
      body ?? {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-raw", version: "1.0.0" },
        },
      },
    ),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

export { API_URL };
