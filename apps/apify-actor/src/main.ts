import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createHttpHandler, InvalidInputError, isToolName, OperationalFetchError, publicError, requirePaidCompletion, runTool,
  type Receipt, type RunOptions, type ToolName,
} from "../../../packages/core/src/index.ts";
import { isObject } from "../../../packages/core/src/input.ts";

export const PPE_EVENTS = {
  verify_doi_and_citation: "citation-verify",
  search_papers_structured: "paper-search",
  citation_graph_expand: "citation-graph",
  check_reference_list: "reference-list-audit",
} as const satisfies Record<ToolName, string>;

type ChargeParams = {
  eventName: (typeof PPE_EVENTS)[ToolName];
  count: 1;
  requestId?: string;
  idempotencyKey?: string;
};

export type Charge = (options: ChargeParams) => Promise<unknown>;

async function confirmCharge(charge: Charge, tool: ToolName, requestId?: string) {
  let result: unknown;
  try {
    result = await charge({ eventName: PPE_EVENTS[tool], count: 1, ...(requestId ? { requestId, idempotencyKey: `citepulse:${requestId}` } : {}) });
  } catch {
    throw requirePaidCompletion("Apify could not confirm the event charge.");
  }
  if (!isObject(result) || result.chargedCount !== 1) {
    throw requirePaidCompletion(result && isObject(result) && result.eventChargeLimitReached === true
      ? "Apify event charge limit reached."
      : "Apify did not confirm one charged event.");
  }
}

export function createApifyStandbyHandler(options: RunOptions & { charge: Charge; multiTenant?: boolean }) {
  const handler = createHttpHandler({
    ...options,
    runtime: "apify-standby",
    events: PPE_EVENTS,
    onCompleted: async (tool, _receipt, request) => {
      if (request.signal.aborted) throw new OperationalFetchError("citepulse", "request cancelled.", true);
      const id = request.headers.get("x-actor-request-id")?.trim();
      if (options.multiTenant && !id) throw requirePaidCompletion("Apify request ID is required for multi-tenant charging.");
      await confirmCharge(options.charge, tool, options.multiTenant ? id : undefined);
    },
  });
  return {
    fetch(request: Request) {
      if (request.method === "GET" && new URL(request.url).pathname === "/" &&
          request.headers.has("x-apify-container-server-readiness-probe")) return Promise.resolve(new Response("ok"));
      return handler.fetch(request);
    },
  };
}

export async function runSingleActorMode(options: RunOptions & {
  input: unknown;
  charge: Charge;
  pushData: (receipt: Receipt) => Promise<unknown>;
}): Promise<Receipt> {
  const input = options.input;
  if (!isObject(input) || !isToolName(input.tool) || !isObject(input.arguments)) {
    throw new InvalidInputError("Actor input must include a supported tool and an arguments object.");
  }
  const receipt = await runTool(input.tool, input.arguments, options);
  await confirmCharge(options.charge, input.tool);
  await options.pushData(receipt);
  return receipt;
}

export function detectStandbyMode(env: Record<string, string | undefined>): boolean {
  if (env.CITEPULSE_ACTOR_MODE === "standby") return true;
  if (env.CITEPULSE_ACTOR_MODE === "single-run") return false;
  if (env.APIFY_META_ORIGIN) return env.APIFY_META_ORIGIN === "STANDBY";
  return Boolean(env.ACTOR_STANDBY_PORT || env.ACTOR_WEB_SERVER_PORT);
}

export function shouldUseOfflineStandby(env: Record<string, string | undefined>, hosted: boolean): boolean {
  return !hosted && env.CITEPULSE_OFFLINE_DEV === "1" && detectStandbyMode(env);
}

async function main() {
  const env = process.env;
  const { Actor } = await import("apify");
  const hosted = Actor.isAtHome();
  const offlineStandby = shouldUseOfflineStandby(env, hosted);
  if (offlineStandby) {
    const port = Number(env.ACTOR_STANDBY_PORT ?? env.ACTOR_WEB_SERVER_PORT ?? env.APIFY_CONTAINER_PORT ?? 4321);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new InvalidInputError("Invalid Standby port.");
    const handler = createApifyStandbyHandler({
      charge: async () => ({ chargedCount: 1 }),
      multiTenant: false,
      openAlexApiKey: env.OPENALEX_API_KEY,
      crossrefMailto: env.CROSSREF_MAILTO,
    });
    const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: handler.fetch });
    console.log(`CitePulse Standby listening on port ${server.port}.`);
    return;
  }

  const standby = detectStandbyMode(env);
  if (!hosted && Actor.configuration.persistStorage) {
    // A fresh local storage root has no directories for the SDK's startup scan.
    await Promise.all(["key_value_stores", "datasets", "request_queues"].map((name) =>
      mkdir(join(Actor.configuration.storageDir, name), { recursive: true })));
  }
  await Actor.init();
  const charge: Charge = (params) => Actor.charge(params);
  if (standby) {
    const port = Number(env.ACTOR_STANDBY_PORT ?? env.ACTOR_WEB_SERVER_PORT ?? env.APIFY_CONTAINER_PORT ?? 4321);
    if (!Number.isInteger(port) || port < (hosted ? 1 : 0) || port > 65535) throw new InvalidInputError("Invalid Standby port.");
    const handler = createApifyStandbyHandler({
      charge,
      openAlexApiKey: env.OPENALEX_API_KEY,
      crossrefMailto: env.CROSSREF_MAILTO,
      multiTenant: Actor.getChargingManager().isMultiTenant,
    });
    const server = Bun.serve({ port, hostname: hosted ? "0.0.0.0" : "127.0.0.1", fetch: handler.fetch });
    console.log(`CitePulse Standby listening on port ${server.port}.`);
    return;
  }
  try {
    await runSingleActorMode({
      charge,
      openAlexApiKey: env.OPENALEX_API_KEY,
      crossrefMailto: env.CROSSREF_MAILTO,
      input: await Actor.getInput(),
      pushData: (receipt) => Actor.pushData(receipt),
    });
    await Actor.exit();
  } catch (error) {
    const failure = publicError(error);
    await Actor.fail(`${failure.code}: ${failure.message}`);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(publicError(error).message);
    process.exitCode = 1;
  });
}
