import { publicError } from "./errors.ts";
import { isObject } from "./input.ts";
import { isToolName, runTool, TOOL_DEFINITIONS, validateToolInput, type Receipt, type RunOptions, type ToolName } from "./tools.ts";

export const SERVER_INFO = { name: "citepulse-mcp", version: "1.0.0" } as const;
export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const MCP_PROTOCOL_VERSION = MCP_VERSIONS[0];

type RpcId = string | number | null;
export type ToolCompletion = (tool: ToolName, receipt: Receipt) => Promise<void>;

function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result } as const;
}

export function rpcError(id: RpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } } as const;
}

function validId(id: unknown): id is Exclude<RpcId, null> {
  return typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
}

export function supportedMcpVersion(value: string) {
  return MCP_VERSIONS.some((version) => version === value);
}

export function countValidMcpToolCalls(items: unknown[]): number {
  return items.filter((item) => {
    if (!isObject(item) || item.jsonrpc !== "2.0" || item.method !== "tools/call" || !validId(item.id) ||
      !isObject(item.params) || !isToolName(item.params.name)) return false;
    try {
      validateToolInput(item.params.name, item.params.arguments ?? {});
      return true;
    } catch {
      return false;
    }
  }).length;
}

export async function handleMcp(
  payload: unknown,
  options: RunOptions & { onCompleted?: ToolCompletion; http?: boolean; executeTool?: (tool: ToolName, input: unknown) => Promise<Receipt> } = {},
) {
  if (!isObject(payload) || payload.jsonrpc !== "2.0") return { status: 400, body: rpcError(null, -32600, "Invalid JSON-RPC request.") };
  const { id, method, params } = payload;
  if (method === undefined && validId(id) && (Object.hasOwn(payload, "result") !== Object.hasOwn(payload, "error"))) {
    return { status: 202, body: null };
  }
  if (typeof method !== "string" || (id !== undefined && !validId(id))) {
    return { status: 400, body: rpcError(null, -32600, "Invalid JSON-RPC request.") };
  }
  // Never run a tool for a notification. An invocation must carry an ID so it can receive its receipt.
  if (id === undefined) return { status: 202, body: null };
  if (params !== undefined && !isObject(params)) return { status: 400, body: rpcError(id, -32602, "Invalid params.") };

  switch (method) {
    case "initialize": {
      const requestedVersion = params?.protocolVersion;
      if (typeof requestedVersion !== "string") return { status: 400, body: rpcError(id, -32602, "Missing protocolVersion.") };
      return { status: 200, body: rpcResult(id, {
        protocolVersion: supportedMcpVersion(requestedVersion) ? requestedVersion : MCP_PROTOCOL_VERSION,
        serverInfo: SERVER_INFO,
        capabilities: { tools: { listChanged: false } },
      }) };
    }
    case "ping": return { status: 200, body: rpcResult(id, {}) };
    case "tools/list": return { status: 200, body: rpcResult(id, { tools: TOOL_DEFINITIONS }) };
    case "tools/call": {
      const tool = params?.name;
      if (!isToolName(tool)) return { status: 400, body: rpcError(id, -32602, "Unknown CitePulse tool.") };
      try {
        const input = params?.arguments ?? {};
        const receipt = await (options.executeTool ? options.executeTool(tool, input) : runTool(tool, input, options));
        await options.onCompleted?.(tool, receipt);
        return { status: 200, body: rpcResult(id, { content: [{ type: "text", text: JSON.stringify(receipt) }], structuredContent: receipt }) };
      } catch (error) {
        if (options.http && error instanceof Response) throw error;
        const cause = publicError(error);
        const data = { error: cause.code, status: cause.status };
        if (options.http) {
          const code = cause.status === 400 ? -32602 : -32000;
          return { status: cause.status, body: rpcError(id, code, cause.message, data) };
        }
        return { status: 200, body: rpcResult(id, {
          isError: true, content: [{ type: "text", text: JSON.stringify({ ...data, message: cause.message }) }],
        }) };
      }
    }
    default: return { status: 200, body: rpcError(id, -32601, "Method not found.") };
  }
}

