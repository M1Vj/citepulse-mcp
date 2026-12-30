import { OperationalFetchError } from "./errors.ts";

export const USER_AGENT = "CitePulse-MCP/1.0 (+https://github.com/M1Vj/citepulse-mcp)";
const HOSTS = {
  crossref: "api.crossref.org",
  openalex: "api.openalex.org",
  arxiv: "export.arxiv.org",
  datacite: "api.datacite.org",
} as const;
export type Source = keyof typeof HOSTS;
export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;
export interface UpstreamOptions {
  fetchImpl?: FetchLike;
  openAlexApiKey?: string;
  crossrefMailto?: string;
}

export const UPSTREAM_BODY_LIMIT = 4 * 1024 * 1024;
const ATTEMPT_MS = 5500;
const RETRY_WAIT_LIMIT_MS = 3500;
const SERVER_COOLDOWN_LIMIT_MS = 60_000;
const ARXIV_INTERVAL_MS = 3000;
const CROSSREF_DOI_INTERVAL_MS = 110;
const CROSSREF_LIST_INTERVAL_MS = 350;

class FifoSlots {
  #active = 0;
  readonly #waiting: (() => void)[] = [];
  constructor(readonly capacity: number) {}

  async run<T>(signal: AbortSignal, work: () => Promise<T>, settling?: () => Promise<unknown> | undefined): Promise<T> {
    signal.throwIfAborted();
    if (this.#active < this.capacity) {
      this.#active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.#waiting.splice(this.#waiting.indexOf(enter), 1);
          reject(signal.reason);
        };
        this.#waiting.push(enter);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    const release = () => {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    };
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const pending = settling?.();
      if (pending) void pending.then(release, release);
      else release();
    }
  }
}

const crossrefSlots = new FifoSlots(1);
const arxivSlots = new FifoSlots(1);
let nextCrossref = 0;
let nextCrossrefList = 0;
let nextArxiv = 0;

export async function boundedText(response: Request | Response, limit: number, signal?: AbortSignal): Promise<string> {
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new RangeError("Body exceeds size limit.");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new RangeError("Body exceeds size limit.");
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

// null means the server requested a delay beyond our local retry budget.
export function retryDelay(header: string | null, now = Date.now()): number | null {
  const wait = retryAfterMs(header, now);
  return wait <= RETRY_WAIT_LIMIT_MS ? wait : null;
}

function retryAfterMs(header: string | null, now = Date.now()): number {
  const value = header?.trim() ?? "";
  let wait = 350;
  if (/^\d+$/.test(value)) wait = Number(value) * 1000;
  else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date) && new Date(date).toUTCString() === value) wait = date - now;
  }
  if (!Number.isFinite(wait)) return /^\d+$/.test(value) ? SERVER_COOLDOWN_LIMIT_MS : 350;
  return Math.min(SERVER_COOLDOWN_LIMIT_MS, Math.max(0, wait));
}

type Attempt = { body: string | null } | { retryIn: number | null; cooldownMs: number; status: number };

export class Upstream {
  readonly #fetch: FetchLike;
  readonly #slots = new FifoSlots(5);

  constructor(readonly options: UpstreamOptions, readonly signal: AbortSignal, readonly deadlineAt: number) {
    this.#fetch = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  }

  async #attempt(source: Source, url: URL, allowMissing: boolean, track: (work: Promise<Attempt>) => void): Promise<Attempt> {
    const timeout = new AbortController();
    const end = setTimeout(() => timeout.abort(), ATTEMPT_MS);
    const signal = AbortSignal.any([this.signal, timeout.signal]);
    try {
      signal.throwIfAborted();
      const headers = new Headers({
        accept: source === "arxiv" ? "application/atom+xml" : "application/json",
        "user-agent": USER_AGENT,
      });
      if (source === "openalex" && this.options.openAlexApiKey) {
        headers.set("authorization", `Bearer ${this.options.openAlexApiKey}`);
      }
      const transport: Promise<Attempt> = (async () => {
        const response = await this.#fetch(url, { method: "GET", redirect: "manual", headers, signal });
        if (signal.aborted || response.redirected || !response.ok) {
          void response.body?.cancel().catch(() => {});
          signal.throwIfAborted();
          if (allowMissing && !response.redirected && response.status === 404) return { body: null };
          if (!response.redirected && (response.status === 429 || response.status === 503)) {
            const cooldownMs = retryAfterMs(response.headers.get("retry-after"));
            return { retryIn: cooldownMs <= RETRY_WAIT_LIMIT_MS ? cooldownMs : null, cooldownMs, status: response.status };
          }
          throw new OperationalFetchError(source, `unexpected HTTP ${response.status}.`, response.status === 504);
        }
        return { body: await boundedText(response, UPSTREAM_BODY_LIMIT, signal) };
      })();
      track(transport);
      return await abortable(transport, signal);
    } catch (error) {
      if (signal.aborted) throw new OperationalFetchError(source, "request deadline exceeded.", true);
      if (error instanceof OperationalFetchError) throw error;
      const detail = error instanceof RangeError ? "response exceeded 4 MiB." : "could not read the upstream response.";
      throw new OperationalFetchError(source, detail);
    } finally {
      clearTimeout(end);
    }
  }

  async text(source: Source, path: string, params: Record<string, string> = {}, allowMissing = false): Promise<string | null> {
    const host = HOSTS[source];
    const url = new URL(path, `https://${host}`);
    if (url.origin !== `https://${host}` || url.username || url.password || url.hash || !path.startsWith("/")) {
      throw new OperationalFetchError(source, "invalid upstream target.");
    }
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (source === "crossref") url.searchParams.set("mailto", this.options.crossrefMailto?.trim() || "contact@m1vj.com");
    const attempts = source === "crossref" ? 3 : 2;
    const isCrossrefList = source === "crossref" && url.pathname === "/works";
    const queue = source === "crossref" ? crossrefSlots : source === "arxiv" ? arxivSlots : undefined;
    let transport: Promise<Attempt> | undefined;
    const request = async () => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const result = await this.#slots.run(this.signal, async () => {
          const next = source === "crossref" ? Math.max(nextCrossref, isCrossrefList ? nextCrossrefList : 0) :
            source === "arxiv" ? nextArxiv : 0;
          if (Math.max(Date.now(), next) >= this.deadlineAt) throw new OperationalFetchError(source, "pacing exceeds the tool deadline.", true);
          await delay(next - Date.now(), this.signal);
          const now = Date.now();
          if (source === "crossref") nextCrossref = now + CROSSREF_DOI_INTERVAL_MS;
          if (isCrossrefList) nextCrossrefList = now + CROSSREF_LIST_INTERVAL_MS;
          if (source === "arxiv") nextArxiv = now + ARXIV_INTERVAL_MS;
          return this.#attempt(source, url, allowMissing, (work) => { transport = work; });
        });
        if ("body" in result) return result.body;
        const retryAt = Date.now() + result.cooldownMs;
        if (source === "crossref") nextCrossref = Math.max(nextCrossref, retryAt);
        if (source === "arxiv") nextArxiv = Math.max(nextArxiv, retryAt);
        if (result.retryIn === null || attempt === attempts - 1 || retryAt >= this.deadlineAt) {
          throw new OperationalFetchError(source, `temporarily unavailable (HTTP ${result.status}).`);
        }
        if (!queue) await delay(result.retryIn, this.signal);
      }
      throw new OperationalFetchError(source, "retry budget exhausted.");
    };
    try {
      // The caller's timeout may arrive before fetch acknowledges cancellation.
      // Hold the shared permit until the underlying transport actually settles.
      return await (queue ? queue.run(this.signal, request, () => transport) : request());
    } catch (error) {
      if (this.signal.aborted) throw new OperationalFetchError(source, "tool deadline exceeded or request cancelled.", true);
      throw error;
    }
  }

  async json(source: Source, path: string, params: Record<string, string> = {}, allowMissing = false): Promise<unknown> {
    const body = await this.text(source, path, params, allowMissing);
    if (body === null) return undefined;
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new OperationalFetchError(source, "response was not valid JSON.");
    }
  }
}
