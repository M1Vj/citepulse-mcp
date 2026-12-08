import { json, type ToolName } from "../../../packages/core/src/index.ts";
import { isObject } from "../../../packages/core/src/input.ts";
import { boundedText } from "../../../packages/core/src/upstream.ts";

export type PaymentMode = "disabled" | "api_key" | "x402" | "hybrid";
export type FacilitatorFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface WorkerEnv {
  CITEPULSE_PAYMENT_MODE?: string;
  CITEPULSE_API_KEYS_SHA256?: string;
  CITEPULSE_X402_PAY_TO?: string;
  CITEPULSE_X402_NETWORK?: string;
  CITEPULSE_X402_ASSET?: string;
  CITEPULSE_X402_FACILITATOR_URL?: string;
  CITEPULSE_X402_ASSET_NAME?: string;
  CITEPULSE_X402_ASSET_VERSION?: string;
}

const PRICES: Record<ToolName, string> = {
  verify_doi_and_citation: "10000",
  search_papers_structured: "5000",
  citation_graph_expand: "10000",
  check_reference_list: "20000",
};
const BASE_MAINNET = "eip155:8453";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;

export function resolvePaymentMode(env: WorkerEnv): PaymentMode {
  const value = env.CITEPULSE_PAYMENT_MODE?.trim().toLowerCase();
  return value === "disabled" || value === "api_key" || value === "x402" ? value : "hybrid";
}

async function authorized(headers: Headers, configured: string | undefined): Promise<boolean> {
  const hashes = (configured ?? "").split(",").map((value) => value.trim().toLowerCase())
    .filter((value) => /^[0-9a-f]{64}$/.test(value));
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  const keys = [headers.get("x-rapidapi-proxy-secret"), headers.get("x-api-key"), bearer].filter((key): key is string => Boolean(key));
  const digests = await Promise.all(keys.map(async (key) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))));
  let match = 0;
  for (const digest of digests) {
    for (const allowed of hashes) {
      let diff = 0;
      for (let i = 0; i < digest.length; i++) diff |= digest[i]! ^ Number.parseInt(allowed.slice(i * 2, i * 2 + 2), 16);
      match |= Number(diff === 0);
    }
  }
  return match === 1;
}

function specification(request: Request, tool: ToolName, env: WorkerEnv) {
  const network = env.CITEPULSE_X402_NETWORK?.trim() || BASE_MAINNET;
  const asset = env.CITEPULSE_X402_ASSET?.trim() || BASE_USDC;
  const payTo = env.CITEPULSE_X402_PAY_TO?.trim() ?? "";
  const isBaseUsdc = network === BASE_MAINNET && asset.toLowerCase() === BASE_USDC.toLowerCase();
  const name = env.CITEPULSE_X402_ASSET_NAME?.trim() || (isBaseUsdc ? "USD Coin" : "");
  const version = env.CITEPULSE_X402_ASSET_VERSION?.trim() || (isBaseUsdc ? "2" : "");
  if (!/^eip155:[1-9]\d*$/.test(network) || !EVM_ADDRESS.test(asset) || !EVM_ADDRESS.test(payTo) ||
      /^0x0{40}$/i.test(payTo) || !name || !version) return undefined;
  const paymentRequirements = {
    scheme: "exact", network, amount: PRICES[tool], asset, payTo, maxTimeoutSeconds: 60, extra: { name, version },
  };
  const resource = { url: request.url, description: `CitePulse MCP: ${tool}`, mimeType: "application/json" };
  return { paymentRequirements, resource };
}

function encodeHeader(value: unknown): string {
  return btoa(Array.from(new TextEncoder().encode(JSON.stringify(value)), (byte) => String.fromCharCode(byte)).join(""));
}

type PaymentSpec = NonNullable<ReturnType<typeof specification>>;

function paymentRequired(reason: string, message: string, spec?: PaymentSpec): Response {
  const challenge = spec && { x402Version: 2, error: message, resource: spec.resource, accepts: [spec.paymentRequirements], extensions: {} };
  return json({ error: "PAYMENT_REQUIRED", reason, message }, 402, challenge ? { "PAYMENT-REQUIRED": encodeHeader(challenge) } : {});
}

function decodePayment(header: string, spec: PaymentSpec): Record<string, unknown> | undefined {
  if (header.length > 16_384) return undefined;
  try {
    const bytes = Uint8Array.from(atob(header), (character) => character.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isObject(parsed) || parsed.x402Version !== 2 || !isObject(parsed.payload) || !isObject(parsed.accepted)) return undefined;
    const accepted = parsed.accepted;
    const expected = spec.paymentRequirements;
    if (accepted.scheme !== expected.scheme || accepted.network !== expected.network || accepted.amount !== expected.amount ||
      accepted.asset !== expected.asset || accepted.payTo !== expected.payTo) return undefined;
    if (parsed.resource !== undefined && (!isObject(parsed.resource) || parsed.resource.url !== spec.resource.url)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function facilitatorEndpoint(value: string | undefined): string | undefined {
  try {
    const url = new URL(value?.trim() ?? "");
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
      return url.href.replace(/\/+$/, "");
    }
  } catch {
    return undefined;
  }
}

async function facilitatorCall(fetchImpl: FacilitatorFetch, endpoint: string, body: object, requestSignal: AbortSignal) {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(8000)]);
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST", redirect: "manual", signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    const value: unknown = JSON.parse(await boundedText(response, 65_536, signal));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function evaluatePaymentGate(
  request: Request, tool: ToolName, callCount: number, env: WorkerEnv,
  fetchImpl: FacilitatorFetch = (url, init) => globalThis.fetch(url, init),
): Promise<Response | (() => Promise<string | Response>) | undefined> {
  const mode = resolvePaymentMode(env);
  if (mode === "disabled") return undefined;
  if (mode !== "x402" && await authorized(request.headers, env.CITEPULSE_API_KEYS_SHA256)) return undefined;
  if (mode === "api_key") return json({ error: "UNAUTHORIZED", message: "A valid API key is required." }, 401, {
    "WWW-Authenticate": 'Bearer realm="citepulse-mcp"',
  });
  if (callCount > 1) return json({
    error: "BATCH_PAID_CALL_LIMIT", message: "Use an API key or submit one x402-paid tool call per HTTP request.",
  }, 400);

  const spec = specification(request, tool, env);
  const endpoint = facilitatorEndpoint(env.CITEPULSE_X402_FACILITATOR_URL);
  if (!spec || !endpoint) return paymentRequired("x402_misconfigured", "Payment is unavailable.");
  const signature = request.headers.get("payment-signature");
  if (!signature) return paymentRequired("payment_header_missing", "Payment is required.", spec);
  const paymentPayload = decodePayment(signature, spec);
  if (!paymentPayload) return paymentRequired("payment_header_invalid", "Invalid payment signature or requirements.", spec);

  const body = { x402Version: 2, paymentPayload, paymentRequirements: spec.paymentRequirements };
  const verified = await facilitatorCall(fetchImpl, `${endpoint}/verify`, body, request.signal);
  if (verified?.isValid !== true) return paymentRequired("payment_invalid", "Payment verification failed.", spec);

  return async () => {
    const settlement = await facilitatorCall(fetchImpl, `${endpoint}/settle`, body, request.signal);
    if (settlement?.success !== true || settlement.network !== spec.paymentRequirements.network ||
      typeof settlement.transaction !== "string" || !/^0x[0-9a-f]{64}$/i.test(settlement.transaction)) {
      return paymentRequired("settlement_failed", "Payment settlement was not confirmed.", spec);
    }
    return encodeHeader(settlement);
  };
}
