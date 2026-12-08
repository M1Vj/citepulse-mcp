import { createHttpHandler, type FetchLike } from "../../../packages/core/src/index.ts";
import { evaluatePaymentGate, resolvePaymentMode, type FacilitatorFetch, type WorkerEnv } from "./paymentGate.ts";

export interface Env extends WorkerEnv {
  OPENALEX_API_KEY?: string;
  CROSSREF_MAILTO?: string;
}

export function createWorkerHandler(options: { fetchImpl?: FetchLike; facilitatorFetchImpl?: FacilitatorFetch } = {}) {
  return {
    fetch(request: Request, env: Env = {}): Promise<Response> {
      return createHttpHandler({
        runtime: "cloudflare-worker",
        fetchImpl: options.fetchImpl,
        openAlexApiKey: env.OPENALEX_API_KEY,
        crossrefMailto: env.CROSSREF_MAILTO,
        metadata: { payment_mode: resolvePaymentMode(env) },
        authorize: (request, tool, toolCalls) => evaluatePaymentGate(request, tool, toolCalls, env, options.facilitatorFetchImpl),
      }).fetch(request);
    },
  };
}

export default createWorkerHandler();
