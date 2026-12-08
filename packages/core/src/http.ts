import openapi from "../../../openapi.json";
import { publicError } from "./errors.ts";
import { countValidMcpToolCalls, handleMcp, MCP_PROTOCOL_VERSION, rpcError, SERVER_INFO, supportedMcpVersion } from "./mcp.ts";
import { isToolName, runTool, TOOL_DEFINITIONS, validateToolInput, type Receipt, type RunOptions, type ToolName } from "./tools.ts";
import { boundedText } from "./upstream.ts";

const REQUEST_BODY_LIMIT = 2 * 1024 * 1024;
const MAX_MCP_BATCH = 10;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, X-API-Key, X-RapidAPI-Proxy-Secret, PAYMENT-SIGNATURE",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
};

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  for (const [key, value] of Object.entries(CORS)) responseHeaders.set(key, value);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

type Settle = () => Promise<string | Response>;

interface HttpOptions extends RunOptions {
  runtime: string;
  authorize?: (request: Request, tool: ToolName, toolCalls: number) => Promise<Response | Settle | undefined>;
  onCompleted?: (tool: ToolName, receipt: Receipt, request: Request) => Promise<void>;
  events?: Record<ToolName, string>;
  metadata?: Record<string, unknown>;
}

export function createHttpHandler(options: HttpOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const isMcp = path === "/mcp";
      if (isMcp) {
        const origin = request.headers.get("origin");
        if (origin !== null && origin !== url.origin) return json({ error: "FORBIDDEN_ORIGIN", message: "Invalid MCP origin." }, 403);
      }
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (request.method === "GET") {
        if (path === "/" || path === "/health") return json({
          service: SERVER_INFO.name, version: SERVER_INFO.version, runtime: options.runtime, status: "ok",
          mcp_endpoint: `${url.origin}/mcp`, openapi_endpoint: `${url.origin}/openapi.json`, ...(options.events && { events: options.events }),
          ...options.metadata,
        });
        if (path === "/openapi.json") return json({ ...openapi, servers: [{ url: url.origin }] });
        if (path === "/.well-known/mcp.json") return json({
          ...SERVER_INFO, protocolVersion: MCP_PROTOCOL_VERSION, transport: "streamable-http",
          endpoints: { mcp: `${url.origin}/mcp`, rest: `${url.origin}/v1/{tool}` }, tools: TOOL_DEFINITIONS,
          ...options.metadata,
        });
      }
      if (isMcp && request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED", message: "Use POST /mcp." }, 405, { Allow: "POST, OPTIONS" });
      const tool = request.method === "POST" && path.startsWith("/v1/") ? path.slice(4) : undefined;
      if (!isMcp && !isToolName(tool)) return json({ error: "NOT_FOUND", message: "Route or tool not found." }, 404);

      const version = request.headers.get("mcp-protocol-version");
      if (isMcp && version !== null && !supportedMcpVersion(version)) return json(rpcError(null, -32600, "Unsupported MCP protocol version."), 400);
      let payload: unknown;
      try {
        payload = JSON.parse(await boundedText(request, REQUEST_BODY_LIMIT, request.signal)) as unknown;
      } catch (error) {
        const tooLarge = error instanceof RangeError;
        const message = tooLarge ? "Request body exceeds 2 MiB." : "Request body must be valid UTF-8 JSON.";
        return json(isMcp ? rpcError(null, -32700, message) : { error: "INVALID_INPUT", message }, 400);
      }
      const runOptions = { ...options, signal: request.signal };
      const batch = isMcp && Array.isArray(payload) ? payload : undefined;
      if (batch && (batch.length === 0 || batch.length > MAX_MCP_BATCH || (version !== null && version !== "2025-03-26"))) {
        return json(rpcError(null, -32600, "MCP batches require 2025-03-26 and 1–10 messages."), 400);
      }
      const toolCalls = options.authorize && batch ? countValidMcpToolCalls(batch) : 1;
      const responseHeaders = new Headers();
      const executeTool = async (name: ToolName, input: unknown) => {
        validateToolInput(name, input);
        const payment = await options.authorize?.(request, name, toolCalls);
        if (payment instanceof Response) throw payment;
        const receipt = await runTool(name, input, runOptions);
        request.signal.throwIfAborted();
        await options.onCompleted?.(name, receipt, request);
        if (payment) {
          const settlement = await payment();
          if (settlement instanceof Response) throw settlement;
          responseHeaders.set("PAYMENT-RESPONSE", settlement);
        }
        return receipt;
      };
      if (isMcp) {
        try {
          const mcpOptions = { http: true, executeTool };
          if (batch) {
            const responses = await Promise.all(batch.map((item) => handleMcp(item, mcpOptions)));
            const bodies = responses.flatMap(({ body }) => body === null ? [] : [body]);
            return bodies.length ? json(bodies, 200, responseHeaders) : new Response(null, { status: 202, headers: CORS });
          }
          const result = await handleMcp(payload, mcpOptions);
          return result.body === null ? new Response(null, { status: result.status, headers: CORS }) :
            json(result.body, result.status, responseHeaders);
        } catch (error) {
          if (error instanceof Response) return error;
          return json(rpcError(null, -32000, "Citation processing failed."), 500);
        }
      }
      if (!isToolName(tool)) return json({ error: "NOT_FOUND", message: "Tool not found." }, 404);
      try {
        return json(await executeTool(tool, payload), 200, responseHeaders);
      } catch (error) {
        if (error instanceof Response) return error;
        const failure = publicError(error);
        return json({ error: failure.code, message: failure.message }, failure.status);
      }
    },
  };
}
