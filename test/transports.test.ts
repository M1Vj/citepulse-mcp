import { expect, test } from "bun:test";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApifyStandbyHandler, detectStandbyMode, PPE_EVENTS, runSingleActorMode, shouldUseOfflineStandby, type Charge } from "../apps/apify-actor/src/main.ts";
import prices from "../apps/apify-actor/.actor/pay_per_event.json";
import actorInputSchema from "../apps/apify-actor/.actor/input_schema.json";
import worker, { createWorkerHandler, type Env } from "../apps/worker/src/index.ts";
import server from "../server.json";
import openapi from "../openapi.json";
import { TOOL_NAMES } from "../packages/core/src/index.ts";
import { arxivFeed, DOI, fixtures } from "./fixtures.ts";

const BASE = "https://fixture.citepulse.example";
const VERIFY = "/v1/verify_doi_and_citation";

function post(path: string, body: unknown, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body), ...init });
}

function rpc(method: string, params?: object) {
  return { jsonrpc: "2.0", id: 12, method, params };
}

test("Standby readiness, health and MCP discovery complete without a charge", async () => {
  const charges: unknown[] = [];
  const handler = createApifyStandbyHandler({ charge: async (params) => { charges.push(params); }, fetchImpl: fixtures() });
  expect(await (await handler.fetch(new Request(`${BASE}/`, { headers: { "x-apify-container-server-readiness-probe": "1" } }))).text()).toBe("ok");
  expect((await handler.fetch(new Request(`${BASE}/health`))).status).toBe(200);
  expect((await handler.fetch(new Request(`${BASE}/mcp`))).status).toBe(405);
  expect((await handler.fetch(post("/mcp", rpc("initialize", { protocolVersion: "2025-03-26" })))).status).toBe(200);
  expect(await (await handler.fetch(post("/mcp", rpc("tools/list")))).json()).toMatchObject({ result: {
    tools: TOOL_NAMES.map((name) => expect.objectContaining({ name })),
  } });
  expect((await handler.fetch(post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
  expect((await handler.fetch(post("/mcp", { jsonrpc: "2.0", method: "tools/call", params: { name: "verify_doi_and_citation", arguments: { doi: DOI } } }))).status).toBe(202);
  expect((await handler.fetch(post("/mcp", rpc("ping"), { headers: { origin: "https://other.invalid" } }))).status).toBe(403);
  expect((await handler.fetch(post("/mcp", rpc("ping"), { headers: { "mcp-protocol-version": "invalid" } }))).status).toBe(400);
  expect(charges).toEqual([]);
});

test("REST charges one event after every provider finishes and forwards the multi-tenant request ID", async () => {
  const steps: string[] = [];
  const charge: Charge = async (params) => {
    steps.push("charge");
    expect(params).toEqual({ eventName: "citation-verify", count: 1, requestId: "request-1", idempotencyKey: "citepulse:request-1" });
    return { chargedCount: 1, eventChargeLimitReached: true };
  };
  const handler = createApifyStandbyHandler({
    charge, multiTenant: true,
    fetchImpl: fixtures(async (url) => {
      if (url.searchParams.has("filter")) {
        await Bun.sleep(2);
        steps.push("last-upstream");
      }
      return undefined;
    }),
  });
  const response = await handler.fetch(post(VERIFY, { doi: DOI }, { headers: { "x-actor-request-id": "request-1" } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ schema_version: "citepulse_receipt_v1", receipt_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(steps).toEqual(["last-upstream", "charge"]);
});

test("MCP tool result has the same receipt as REST and one event per call", async () => {
  const charges: unknown[] = [];
  const handler = createApifyStandbyHandler({ fetchImpl: fixtures(), charge: async (options) => { charges.push(options); return { chargedCount: 1 }; } });
  const rest = await handler.fetch(post(VERIFY, { doi: DOI }));
  const mcp = await handler.fetch(post("/mcp", rpc("tools/call", { name: "verify_doi_and_citation", arguments: { doi: DOI } })));
  expect(mcp.status).toBe(200);
  const restBody = await rest.json();
  expect(await mcp.json()).toEqual({ jsonrpc: "2.0", id: 12, result: {
    content: [{ type: "text", text: JSON.stringify(restBody) }], structuredContent: restBody,
  } });
  expect(charges).toEqual([{ eventName: "citation-verify", count: 1 }, { eventName: "citation-verify", count: 1 }]);
});

test.each([undefined, null, {}, { chargedCount: 0 }, { chargedCount: 0.5 }, { chargedCount: 2 }, { chargedCount: NaN }])(
  "fails closed with 402 on unconfirmed billing %j", async (result) => {
    const handler = createApifyStandbyHandler({ charge: async () => result, fetchImpl: fixtures() });
    const rest = await handler.fetch(post(VERIFY, { doi: DOI }));
    expect(rest.status).toBe(402);
    expect(await rest.json()).toMatchObject({ error: "PAYMENT_REQUIRED" });
    const mcp = await handler.fetch(post("/mcp", rpc("tools/call", { name: "verify_doi_and_citation", arguments: { doi: DOI } })));
    expect(mcp.status).toBe(402);
    expect(await mcp.json()).toMatchObject({ id: 12, error: { data: { error: "PAYMENT_REQUIRED", status: 402 } } });
  },
);

test("withholds a billable response when multi-tenant attribution is missing or SDK rejects charging", async () => {
  let charges = 0;
  const charge: Charge = async () => { charges++; throw new Error("fixture private exception"); };
  const handler = createApifyStandbyHandler({ charge, multiTenant: true, fetchImpl: fixtures() });
  expect((await handler.fetch(post(VERIFY, { doi: DOI }))).status).toBe(402);
  expect(charges).toBe(0);
  const response = await handler.fetch(post(VERIFY, { doi: DOI }, { headers: { "x-actor-request-id": "request-2" } }));
  expect(response.status).toBe(402);
  expect(await response.text()).not.toContain("fixture private exception");
  expect(charges).toBe(1);
});

test("invalid inputs, upstream outages and deadlines trigger zero events on REST and MCP", async () => {
  let charges = 0;
  let retries = 0;
  const charge: Charge = async () => { charges++; return { chargedCount: 1 }; };
  const fetchImpl = fixtures((url) => {
    if (url.hostname !== "api.datacite.org") return new Response(null, { status: 502 });
    retries++;
    return new Response(null, { status: 503, headers: { "Retry-After": "0" } });
  });
  const handler = createApifyStandbyHandler({ charge, fetchImpl });
  expect((await handler.fetch(post(VERIFY, { doi: "invalid" }))).status).toBe(400);
  expect((await handler.fetch(post(VERIFY, null, { body: "{" }))).status).toBe(400);
  expect(retries).toBe(0);
  expect((await handler.fetch(post(VERIFY, { doi: DOI }))).status).toBe(502);
  expect((await handler.fetch(post("/mcp", rpc("tools/call", { name: "verify_doi_and_citation", arguments: { doi: DOI } })))).status).toBe(502);
  expect(retries).toBe(4);
  const abort = new AbortController();
  const timeoutHandler = createApifyStandbyHandler({ charge, fetchImpl: fixtures((url, init) =>
    url.hostname === "api.crossref.org" ? new Promise<Response>((_, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }) : undefined) });
  const pending = timeoutHandler.fetch(post(VERIFY, { doi: DOI }, { signal: abort.signal }));
  setTimeout(() => abort.abort(), 15);
  expect((await pending).status).toBe(504);
  expect(charges).toBe(0);
});

test("manual redirects, malformed upstream bodies and long Retry-After are zero-charge 502s", async () => {
  const examples: (() => Response)[] = [
    () => new Response(null, { status: 302, headers: { Location: "https://other.invalid" } }),
    () => new Response("{broken"),
    () => Response.json({ missing: true }),
    () => new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
  ];
  for (const makeResponse of examples) {
    let charges = 0;
    const calls: URL[] = [];
    const handler = createApifyStandbyHandler({
      charge: async () => { charges++; return { chargedCount: 1 }; },
      fetchImpl: fixtures((url) => url.hostname === "api.datacite.org" ? makeResponse() : new Response(null, { status: 502 }), calls),
    });
    expect((await handler.fetch(post(VERIFY, { doi: DOI }))).status).toBe(502);
    expect(charges).toBe(0);
    expect(calls.filter((url) => url.hostname === "api.datacite.org")).toHaveLength(1);
    expect(calls.some((url) => url.hostname === "other.invalid")).toBe(false);
  }
});

test("hosted Actors never take the offline standby shortcut", () => {
  expect(shouldUseOfflineStandby({ CITEPULSE_OFFLINE_DEV: "1", CITEPULSE_ACTOR_MODE: "standby" }, true)).toBe(false);
  expect(shouldUseOfflineStandby({ CITEPULSE_OFFLINE_DEV: "1", CITEPULSE_ACTOR_MODE: "standby" }, false)).toBe(true);
});

test("streamed upstream payloads exceeding 4 MiB are cancelled and never charged", async () => {
  let cancelled = false;
  let charged = false;
  const fetchImpl = fixtures((url) => url.hostname === "api.openalex.org" ? new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  })) : new Response(null, { status: 502 }));
  const handler = createApifyStandbyHandler({ charge: async () => { charged = true; return { chargedCount: 1 }; }, fetchImpl });
  const response = await handler.fetch(post("/v1/citation_graph_expand", { doi: DOI }));
  expect(response.status).toBe(502);
  expect(await response.text()).toContain("exceeded 4 MiB");
  expect(cancelled).toBe(true);
  expect(charged).toBe(false);
});

test("an incomplete upstream body reaches the attempt deadline and is cancelled without charging", async () => {
  let cancelled = false;
  let charges = 0;
  const handler = createApifyStandbyHandler({
    charge: async () => { charges++; return { chargedCount: 1 }; },
    fetchImpl: fixtures((url) => url.hostname === "api.datacite.org" ? new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      cancel() { cancelled = true; },
    })) : new Response(null, { status: 502 })),
  });
  const response = await handler.fetch(post(VERIFY, { doi: DOI }));
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({ error: "UPSTREAM_TIMEOUT" });
  expect(cancelled).toBe(true);
  expect(charges).toBe(0);
}, 8000);

test("arXiv Atom empty feeds complete and malformed feeds return partial search results", async () => {
  const input = { query: "citation verification" };
  let charges = 0;
  const charge: Charge = async () => { charges++; return { chargedCount: 1 }; };
  for (const body of [arxivFeed(), "<!DOCTYPE feed><feed/>", "<feed><entry></feed>", "<feed/>"]) {
    const handler = createApifyStandbyHandler({
      charge, fetchImpl: fixtures((url) => url.hostname === "export.arxiv.org" ? new Response(body) : undefined),
    });
    const response = await handler.fetch(post("/v1/search_papers_structured", input));
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt.result.status).toBe(body === arxivFeed() ? "complete" : "partial");
    if (body !== arxivFeed()) expect(receipt.not_tested).toContain("arxiv");
  }
  expect(charges).toBe(4);
}, 15000);

test("single-run persists one completed reference-list receipt after a confirmed charge", async () => {
  const actions: string[] = [];
  const scope = {
    input: { tool: "check_reference_list", arguments: { references: [DOI, "10.1234/unknown"] } }, fetchImpl: fixtures(),
    charge: async (params: { eventName: string; count: number }) => { actions.push(`${params.eventName}:${params.count}`); return { chargedCount: 1 }; },
    pushData: async (item: { schema_version: string }) => { actions.push(item.schema_version); },
  };
  await runSingleActorMode(scope);
  expect(actions).toEqual(["reference-list-audit:1", "citepulse_receipt_v1"]);
  actions.length = 0;
  await expect(runSingleActorMode({ ...scope, charge: async () => { actions.push("unconfirmed"); } })).rejects.toMatchObject({ status: 402 });
  expect(actions).toEqual(["unconfirmed"]);
  await expect(runSingleActorMode({ ...scope, input: { tool: "check_reference_list", arguments: [] } })).rejects.toMatchObject({ status: 400 });
});

test("Worker serves OpenAPI 3.0.2 and evaluates every API credential after validation", async () => {
  const token = "sample-fixture-token";
  const env = { CITEPULSE_PAYMENT_MODE: "api_key", CITEPULSE_API_KEYS_SHA256: new Bun.CryptoHasher("sha256").update(token).digest("hex") };
  const handler = createWorkerHandler({ fetchImpl: fixtures() });
  const response = await worker.fetch(new Request(`${BASE}/openapi.json`), env);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...openapi, servers: [{ url: BASE }] });
  expect(openapi.openapi).toBe("3.0.2");
  JSON.stringify(openapi, (key, value) => {
    expect(key).not.toBe("const");
    if (key === "type") expect(Array.isArray(value) || value === "null").toBe(false);
    return value;
  });
  for (const tool of TOOL_NAMES) expect(Object.hasOwn(openapi.paths, `/v1/${tool}`)).toBe(true);
  expect((await handler.fetch(post(VERIFY, { doi: "invalid" }), env)).status).toBe(400);
  expect((await handler.fetch(post(VERIFY, { doi: DOI }), env)).status).toBe(401);
  expect((await handler.fetch(post(VERIFY, { doi: DOI }))).status).toBe(402);
  expect((await handler.fetch(post(VERIFY, { doi: DOI }), { CITEPULSE_PAYMENT_MODE: "typo" })).status).toBe(402);
  for (const headers of [
    { authorization: "Bearer forwarded-token", "x-api-key": "wrong", "x-rapidapi-proxy-secret": token },
    { authorization: "Bearer forwarded-token", "x-api-key": token, "x-rapidapi-proxy-secret": "wrong" },
    { authorization: `Bearer ${token}`, "x-api-key": "wrong", "x-rapidapi-proxy-secret": "wrong" },
  ]) expect((await handler.fetch(post(VERIFY, { doi: DOI }, { headers }), env)).status).toBe(200);
});

test("Worker 2025-03-26 batches preserve IDs, suppress notifications, and cap execution at ten messages", async () => {
  const inputs = { name: "verify_doi_and_citation", arguments: { doi: DOI } };
  const calls: URL[] = [];
  const handler = createWorkerHandler({ fetchImpl: fixtures(undefined, calls) });
  const env: Env = { CITEPULSE_PAYMENT_MODE: "disabled" };
  const headers = { "MCP-Protocol-Version": "2025-03-26" };
  const valid = rpc("tools/call", inputs);
  const invalid = { ...rpc("tools/call", { ...inputs, arguments: { doi: "invalid" } }), id: "bad" };
  const notification = { jsonrpc: "2.0", method: "tools/call", params: inputs };
  for (const batch of [[], Array(11).fill(valid)]) {
    const response = await handler.fetch(post("/mcp", batch, { headers }), env);
    expect(response.status).toBe(400);
  }
  expect((await handler.fetch(post("/mcp", [valid], { headers: { "MCP-Protocol-Version": "2025-11-25" } }), env)).status).toBe(400);
  expect((await handler.fetch(post("/mcp", [notification], { headers }), env)).status).toBe(202);
  expect((await handler.fetch(post("/mcp", invalid, { headers }))).status).toBe(400);
  expect(calls).toHaveLength(0);
  const response = await handler.fetch(post("/mcp", [valid, notification, invalid, { ...rpc("ping"), id: "ping" }], { headers }), env);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([
    expect.objectContaining({ id: 12, result: expect.objectContaining({ structuredContent: expect.objectContaining({ tool: inputs.name }) }) }),
    expect.objectContaining({ id: "bad", error: expect.objectContaining({ code: -32602 }) }),
    { jsonrpc: "2.0", id: "ping", result: {} },
  ]);
});

test("Worker x402 challenges with Base USDC, verifies first and withholds the receipt unless settlement succeeds", async () => {
  const env: Env = {
    CITEPULSE_PAYMENT_MODE: "x402", CITEPULSE_X402_FACILITATOR_URL: "https://facilitator.invalid",
    CITEPULSE_X402_PAY_TO: `0x${"a".repeat(40)}`,
  };
  const actions: string[] = [];
  let settle = false;
  let outage = false;
  const handler = createWorkerHandler({
    fetchImpl: fixtures(() => { actions.push("upstream"); return outage ? new Response(null, { status: 502 }) : undefined; }),
    facilitatorFetchImpl: async (url, init) => {
      const action = new URL(url).pathname;
      actions.push(action);
      expect(init.redirect).toBe("manual");
      expect(JSON.parse(String(init.body))).toMatchObject({
        x402Version: 2, paymentRequirements: { network: "eip155:8453", extra: { name: "USD Coin", version: "2" } },
      });
      return Response.json(action === "/verify" ? { isValid: true } :
        { success: settle, network: "eip155:8453", transaction: `0x${"b".repeat(64)}` });
    },
  });
  const compute = (headers?: HeadersInit, doi = DOI) => handler.fetch(post(VERIFY, { doi }, { headers }), env);
  const challenge = await compute();
  expect(challenge.status).toBe(402);
  const { accepts: [accepted] } = JSON.parse(atob(challenge.headers.get("PAYMENT-REQUIRED")!));
  expect(accepted).toMatchObject({ amount: "10000", network: "eip155:8453", extra: { name: "USD Coin", version: "2" } });
  const headers = { "PAYMENT-SIGNATURE": btoa(JSON.stringify({ x402Version: 2, accepted, payload: { signature: "synthetic" } })) };
  expect((await compute(headers, "invalid")).status).toBe(400);
  expect((await compute({ "PAYMENT-SIGNATURE": "bad" })).status).toBe(402);
  const call = rpc("tools/call", { name: "verify_doi_and_citation", arguments: { doi: DOI } });
  expect((await handler.fetch(post("/mcp", [call, { ...call, id: 13 }], { headers }), env)).status).toBe(400);
  expect(actions).toEqual([]);
  outage = true;
  expect((await compute(headers)).status).toBe(502);
  expect(actions[0]).toBe("/verify");
  expect(actions).not.toContain("/settle");
  outage = false;
  actions.length = 0;
  const denied = await compute(headers);
  expect(denied.status).toBe(402);
  expect(await denied.json()).not.toHaveProperty("receipt_sha256");
  expect(actions[0]).toBe("/verify");
  expect(actions.at(-1)).toBe("/settle");
  settle = true;
  const paid = await compute(headers);
  expect(paid.status).toBe(200);
  expect(JSON.parse(atob(paid.headers.get("PAYMENT-RESPONSE")!))).toMatchObject({ success: true });
  expect(await paid.json()).toHaveProperty("receipt_sha256");
});

test("Actor config, registry metadata and price declarations agree with the tool set", async () => {
  expect(actorInputSchema.properties.tool.enum).toEqual(TOOL_NAMES);
  expect(server.name).toBe("io.github.M1Vj/citepulse-mcp");
  expect(server.description.length).toBeLessThanOrEqual(100);
  expect(TOOL_NAMES.map((name) => prices[PPE_EVENTS[name]].eventPriceUsd)).toEqual([0.010, 0.005, 0.010, 0.020]);
  expect(detectStandbyMode({ APIFY_META_ORIGIN: "WEB", ACTOR_STANDBY_PORT: "4321" })).toBe(false);
  expect(detectStandbyMode({ APIFY_META_ORIGIN: "STANDBY" })).toBe(true);
  expect(detectStandbyMode({ ACTOR_STANDBY_PORT: "4321" })).toBe(true);
  for (const actorPath of ["../.actor/actor.json", "../apps/apify-actor/.actor/actor.json"]) {
    const path = new URL(actorPath, import.meta.url);
    const actor = await Bun.file(path).json();
    expect(actor.usesStandbyMode).toBe(true);
    expect(actor.webServerMcpPath).toBe("/mcp");
    for (const field of ["input", "output", "dockerfile", "webServerSchema"]) await access(new URL(actor[field], path));
    expect(new URL(actor.readme, path).pathname).toBe(new URL("../apps/apify-actor/.actor/README.md", import.meta.url).pathname);
    await access(new URL(actor.readme, path));
    if (actorPath.includes("apify-actor")) expect(actor.dockerContextDir).toBe("../../..");
  }
});

test("the actual CLI stdio entrypoint keeps stdout newline-delimited JSON-RPC", async () => {
  const child = Bun.spawn([process.execPath, "apps/cli/src/cli.ts", "mcp-stdio"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(`${JSON.stringify(rpc("initialize", { protocolVersion: "2025-11-25" }))}\n{invalid\n${JSON.stringify(rpc("tools/list"))}\n`);
  child.stdin.end();
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(status).toBe(0);
  expect(stderr).toBe("");
  const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatchObject({ result: { protocolVersion: "2025-11-25", serverInfo: { name: "citepulse-mcp" } } });
  expect(lines[1]).toMatchObject({ error: { code: -32700 } });
  expect(lines[2].result.tools.map(({ name }: { name: string }) => name)).toEqual(TOOL_NAMES);
});

test("the actual Apify entrypoint starts from an empty local storage directory", async () => {
  const folder = await mkdtemp(join(tmpdir(), "citepulse-actor-"));
  const entry = fileURLToPath(new URL("../apps/apify-actor/src/main.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, entry], {
    cwd: folder,
    stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH, CITEPULSE_ACTOR_MODE: "standby", CITEPULSE_OFFLINE_DEV: "1", ACTOR_STANDBY_PORT: "0" },
  });
  const reader = child.stdout.getReader();
  const timer = setTimeout(() => child.kill(), 3500);
  try {
    const decoder = new TextDecoder();
    let output = "";
    let port: string | undefined;
    while (!port) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
      port = /CitePulse Standby listening on port (\d+)\./.exec(output)?.[1];
    }
    expect(port).toBeDefined();
    const response = await fetch(`http://127.0.0.1:${port}/`, { headers: { "x-apify-container-server-readiness-probe": "1" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(folder, { recursive: true });
  }
});
