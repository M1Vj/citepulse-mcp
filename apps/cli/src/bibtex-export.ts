import { canonicalJson, RECEIPT_SCHEMA } from "../../../packages/core/src/receipt.ts";
import { InvalidInputError } from "../../../packages/core/src/errors.ts";
import { citationFormats } from "../../../packages/core/src/paper.ts";

const MAX_SELECTIONS = 256;
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024;

type Obj = Record<string, unknown>;
const fail = (message: string): never => { throw new InvalidInputError(message); };
function obj(value: unknown): Obj {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return fail("Expected a JSON object.");
  return value as Obj;
}
function item(value: unknown, index: number): unknown {
  if (!Array.isArray(value) || !Number.isSafeInteger(index) || index < 0 || index >= value.length) return fail("Invalid selection index.");
  return value[index];
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return fail("Expected receipt evidence strings.");
  return value as string[];
}
async function digest(value: unknown): Promise<string> {
  let canonical: string;
  try { canonical = canonicalJson(value); } catch { return fail("Receipt contains a non-JSON value."); }
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function verifyReceipt(value: unknown) {
  const receipt = obj(value);
  const { receipt_sha256, ...payload } = receipt;
  if (receipt.schema_version !== RECEIPT_SCHEMA || typeof receipt_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt_sha256)) return fail("Expected a complete v1 receipt.");
  if (typeof receipt.tool !== "string" || !["verify_doi_and_citation", "check_reference_list", "search_papers_structured", "citation_graph_expand"].includes(receipt.tool)) return fail("Unsupported receipt tool.");
  obj(receipt.input);
  obj(receipt.result);
  strings(receipt.sources);
  strings(receipt.not_tested);
  if (await digest(payload) !== receipt_sha256) return fail("Receipt digest mismatch.");
  return { receipt, receipt_sha256 };
}

function completeOrPartial(value: unknown): "complete" | "partial" {
  if (value !== "complete" && value !== "partial") return fail("Unsupported receipt status.");
  return value;
}
function assessed(result: Obj, limitations: unknown) {
  const status = completeOrPartial(result.status);
  const verdict = result.verdict;
  if (verdict !== "verified" && verdict !== "mismatch" && verdict !== "retracted") return fail("Selected result has no exportable indexed record.");
  const is_retracted = result.is_retracted;
  if (is_retracted !== null && typeof is_retracted !== "boolean") return fail("Malformed retraction evidence.");
  if ((verdict === "retracted") !== (is_retracted === true)) return fail("Inconsistent retraction evidence.");
  const retraction = obj(result.retraction_evidence);
  const indexed = retraction.indexed_flag, notice = retraction.crossref_retraction_notice;
  if ((indexed !== null && typeof indexed !== "boolean") || (notice !== null && typeof notice !== "boolean")) {
    return fail("Malformed retraction evidence.");
  }
  const expectedRetraction = indexed === true || notice === true ? true : indexed ?? notice;
  if (expectedRetraction !== is_retracted) return fail("Inconsistent retraction evidence.");
  return { status, verdict, is_retracted, not_tested: strings(limitations) };
}
function selected(receipt: Obj, path: string) {
  const result = obj(receipt.result);
  let paper: unknown;
  let evidence: { status: string; verdict: string; is_retracted: boolean | null; not_tested: string[] };
  switch (receipt.tool) {
    case "verify_doi_and_citation":
      if (path !== "/result/canonical") return fail("Unsupported verification path.");
      paper = result.canonical;
      evidence = assessed(result, receipt.not_tested);
      break;
    case "check_reference_list": {
      completeOrPartial(result.status);
      const match = /^\/result\/references\/(0|[1-9]\d*)\/canonical$/.exec(path);
      if (!match) return fail("Unsupported reference path.");
      const i = Number(match[1]), row = obj(item(result.references, i));
      if (row.index !== i) return fail("Reference index mismatch.");
      paper = row.canonical;
      evidence = assessed(row, row.not_tested);
      break;
    }
    case "search_papers_structured": {
      const match = /^\/result\/papers\/(0|[1-9]\d*)$/.exec(path);
      if (!match) return fail("Unsupported search path.");
      paper = item(result.papers, Number(match[1]));
      evidence = { status: completeOrPartial(result.status), verdict: "unassessed", is_retracted: null, not_tested: strings(receipt.not_tested) };
      break;
    }
    case "citation_graph_expand": {
      if (result.status !== "found") return fail("No graph work.");
      if (path === "/result/work") paper = result.work;
      else {
        const match = /^\/result\/(referenced_works|citing_works)\/(0|[1-9]\d*)$/.exec(path);
        if (!match) return fail("Unsupported graph path.");
        paper = item(result[match[1]!], Number(match[2]));
      }
      evidence = { status: "found", verdict: "unassessed", is_retracted: null, not_tested: strings(receipt.not_tested) };
      break;
    }
    default: return fail("Unsupported receipt tool.");
  }
  const record = obj(paper);
  const warning = evidence.is_retracted === true
    ? "Selected indexed record carries positive retraction evidence; export does not remove that warning."
    : evidence.verdict === "verified" && evidence.status === "complete" && evidence.is_retracted === false
      ? "Indexed bibliography only; not author identity or full-text proof."
      : "Explicitly selected incomplete, nonverified, or unassessed metadata; export is not a verified citation claim.";
  return { record, evidence, warning };
}

// Only accept the generated single-entry shape, not arbitrary BibTeX input.
function balanced(value: string): boolean {
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    if (char === "\\") { if (i + 1 === value.length) return false; i++; continue; }
    if (char === "{") depth++;
    if (char === "}" && --depth < 0) return false;
  }
  return depth === 0;
}
function extract(record: Obj) {
  if (typeof record.title !== "string" || !record.title.trim() ||
      (record.year !== null && (typeof record.year !== "number" || !Number.isSafeInteger(record.year) || record.year < 1 || record.year > 9999)) ||
      (record.venue !== null && typeof record.venue !== "string")) return fail("Malformed indexed bibliography metadata.");
  const authors = strings(record.authors);
  if (typeof record.bibtex !== "string") return fail("Selected record has no BibTeX.");
  const header = /^(@(?:article|inproceedings|book|incollection|techreport|misc)\{)([a-z0-9_-]+)(,\n)/.exec(record.bibtex);
  if (!header || !record.bibtex.endsWith("\n}")) return fail("Unsupported generated BibTeX header.");
  const tail = record.bibtex.slice(header[0].length);
  const lines = tail.slice(0, -2).split("\n");
  const fields = new Map<string, string>();
  for (const [index, line] of lines.entries()) {
    const field = /^  (title|author|year|journal|booktitle|howpublished|volume|number|pages|publisher|institution|doi|eprint|archivePrefix) = \{([^\r\n]*)\}(,?)$/.exec(line);
    if (!field || fields.has(field[1]!) || (index === 0 && field[1] !== "title") ||
        (field[3] === ",") !== (index < lines.length - 1) || !balanced(field[2]!)) return fail("Unsupported generated BibTeX fields.");
    fields.set(field[1]!, field[2]!);
  }
  // Render only the indexed title with the same escaping as the v1 issuer.
  // A user's original claim can legitimately differ from this indexed record.
  const titleOnly = citationFormats({ source: "crossref", kind: "misc", title: record.title, authors: [] }).bibtex;
  if (/[\r\n]/.test(record.title) || !titleOnly?.endsWith("\n  title = {" + fields.get("title") + "}\n}")) {
    return fail("Indexed title does not match the issued BibTeX.");
  }
  const ids = [["doi", record.doi], ["arxiv", record.arxiv_id], ["oa", record.openalex_id]] as const;
  for (const [, value] of ids) {
    if (value !== null && (typeof value !== "string" || !value.trim())) return fail("Malformed indexed identifier.");
  }
  // A valid digest is not evidence that the indexed identifier matches the issued entry.
  if (typeof record.doi === "string" && (record.doi.length > 512 ||
      !/^10\.\d{4,}(?:\.\d+)*\/[^\s\p{Cc}\p{Cs}\\]+$/u.test(record.doi) ||
      record.doi.split("/").some((segment) => segment === "." || segment === ".."))) return fail("Malformed issued DOI.");
  if (typeof record.arxiv_id === "string" && !/^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})$/.test(record.arxiv_id)) return fail("Malformed issued arXiv identifier.");
  if (typeof record.openalex_id === "string" && !/^W[1-9]\d{0,19}$/.test(record.openalex_id)) return fail("Malformed issued OpenAlex identifier.");
  const expectedDoi = typeof record.doi === "string" ? record.doi.replace(/[{}]/g, (brace) => brace === "{" ? "\\textbraceleft{}" : "\\textbraceright{}") : undefined;
  const expectedArxiv = typeof record.arxiv_id === "string" ? record.arxiv_id : undefined;
  if (fields.get("doi") !== expectedDoi || fields.get("eprint") !== expectedArxiv ||
      fields.get("archivePrefix") !== (expectedArxiv ? "arXiv" : undefined) ||
      fields.get("year") !== (typeof record.year === "number" ? String(record.year) : undefined)) {
    return fail("Indexed identifier or year does not match the issued BibTeX.");
  }
  const body = header[1]! + header[3]! + tail;
  const identity = ids.find(([, value]) => typeof value === "string") ??
    ["metadata", [record.title, authors, record.year, record.venue, body]];
  return {
    identity: ["citepulse-bibtex-stable-v1", ...identity],
    legacyKey: header[2]!, body, head: header[1]!, tail: header[3]! + tail,
  };
}

export async function assembleBibtexCorpus(payload: unknown) {
  const input = obj(payload);
  if (!Array.isArray(input.receipts) || !Array.isArray(input.select) || !input.select.length) return fail("Explicit receipt selections required.");
  if (input.select.length > MAX_SELECTIONS) return fail("Export supports at most 256 selections, including repeats.");
  let remaining = MAX_EXPORT_BYTES;
  const cache = new Map<number, Awaited<ReturnType<typeof verifyReceipt>>>();
  const entries = new Map<string, { seed: string; body: string; bibtex: string }>();
  const mappings = [];
  for (const value of input.select) {
    const selection = obj(value);
    if (typeof selection.receipt !== "number" || typeof selection.path !== "string") return fail("Malformed selection.");
    let verified = cache.get(selection.receipt);
    if (!verified) {
      verified = await verifyReceipt(item(input.receipts, selection.receipt));
      cache.set(selection.receipt, verified);
    }
    const { record, evidence, warning } = selected(verified.receipt, selection.path);
    // Count every occurrence before rendering, hashing or retaining another mapping.
    remaining -= Buffer.byteLength(JSON.stringify({ record, evidence }));
    if (remaining < 0) return fail("Selected records and evidence exceed 4 MiB including repeats.");
    const entry = extract(record);
    const seed = canonicalJson(entry.identity);
    const key = "cpv1_" + await digest(entry.identity);
    const previous = entries.get(key);
    if (previous && (previous.seed !== seed || previous.body !== entry.body)) return fail("Stable key has conflicting identity or bibliography; select one explicit version.");
    if (!previous) entries.set(key, { seed, body: entry.body, bibtex: entry.head + key + entry.tail });
    mappings.push({ receipt: selection.receipt, path: selection.path, receipt_sha256: verified.receipt_sha256,
      source_tool: verified.receipt.tool, legacy_key: entry.legacyKey, stable_key: key, evidence, warning });
  }
  return {
    schema_version: "citepulse_bibtex_export_v1",
    key_scheme: "stable-v1",
    bibtex: [...entries.values()].map((entry) => entry.bibtex).join("\n\n") + "\n",
    mappings,
  };
}
