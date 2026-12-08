import { RECEIPT_SCHEMA } from "../packages/core/src/receipt.ts";
import { TOOL_DEFINITIONS, type ToolName } from "../packages/core/src/tools.ts";

const string = { type: "string" };
const integer = { type: "integer" };
const strings = { type: "array", items: string };
const nullableString = { type: "string", nullable: true };
const nullableInteger = { type: "integer", nullable: true };
const nullableNumber = { type: "number", nullable: true };
const nullableBoolean = { type: "boolean", nullable: true };
const source = { type: "string", enum: ["crossref", "openalex", "arxiv", "datacite"] };
const verdicts = ["verified", "mismatch", "not_found", "retracted", "ambiguous", "unavailable"];
const completionStatus = { type: "string", enum: ["complete", "partial"] };
const verdict = { type: "string", enum: verdicts };
const fieldStatus = { type: "string", enum: ["match", "mismatch", "unavailable", "not_claimed"] };
const fields = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties) });
const array = (items: object) => ({ type: "array", items });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const nullable = (schema: object) => ({ ...schema, nullable: true });

const paper = fields({
  title: string, authors: strings, year: nullableInteger, venue: nullableString, doi: nullableString,
  arxiv_id: nullableString, openalex_id: nullableString, citation_count: nullableInteger,
  open_access_pdf_url: nullableString, bibtex: nullableString, apa: nullableString,
});
const verificationProperties = {
  status: completionStatus,
  verdict,
  match: { type: "string", enum: ["doi", "title", "doi_not_found", "no_close_title", "ambiguous_title"] },
  is_retracted: nullableBoolean,
  metrics: fields({ title_similarity: nullableNumber, author_surname_overlap: nullableNumber, year_delta: nullableInteger, venue_similarity: nullableNumber }),
  field_status: fields({ title: fieldStatus, authors: fieldStatus, year: fieldStatus, venue: fieldStatus }),
  canonical: nullable(paper),
  retraction_evidence: fields({ indexed_flag: nullableBoolean, crossref_retraction_notice: nullableBoolean }),
  source_results: array(fields({ source, candidates: nullableInteger, matched_doi: nullableBoolean })),
};
const schemas = {
  Error: fields({ error: string, message: string }),
  Paper: paper,
  Verification: fields(verificationProperties),
  PaperSearch: fields({ status: completionStatus, papers: array(ref("Paper")),
    counts_by_source: fields({ openalex: nullableInteger, arxiv: nullableInteger, crossref: nullableInteger }) }),
  Graph: fields({
    status: { type: "string", enum: ["found", "not_found"] }, work: nullable(paper), referenced_count: nullableInteger,
    referenced_works: array(ref("Paper")), citing_works: array(ref("Paper")),
    citation_velocity: nullable(fields({
      counts_by_year: array(fields({ year: integer, cited_by_count: integer })), latest_reported_year: nullableInteger,
      latest_year_citations: nullableInteger, previous_year_citations: nullableInteger,
      year_over_year_delta: nullableInteger, year_over_year_percent: nullableNumber,
    })),
  }),
  ReferenceAudit: fields({
    status: completionStatus, total: integer, summary: fields(Object.fromEntries(verdicts.map((value) => [value, integer]))),
    references: array(fields({ index: integer, claim: { type: "object" }, flags: strings, ...verificationProperties, not_tested: strings })),
  }),
};
const output: Record<ToolName, keyof typeof schemas> = {
  verify_doi_and_citation: "Verification", search_papers_structured: "PaperSearch",
  citation_graph_expand: "Graph", check_reference_list: "ReferenceAudit",
};
const examples: Record<ToolName, object> = {
  verify_doi_and_citation: { doi: "10.1038/nature12373" },
  search_papers_structured: { query: "citation analysis", limit: 10 },
  citation_graph_expand: { openalex_id: "W2741809807", limit: 5 },
  check_reference_list: { references: ["10.1038/nature12373", { title: "Attention Is All You Need", authors: ["Ashish Vaswani"], year: 2017 }] },
};

function response(description: string, schema: object) {
  return { description, content: { "application/json": { schema } } };
}

const paths = Object.fromEntries(TOOL_DEFINITIONS.map((tool) => [`/v1/${tool.name}`, {
  post: {
    operationId: tool.name,
    summary: tool.name.replaceAll("_", " "),
    description: tool.description,
    requestBody: { required: true, content: { "application/json": { schema: tool.inputSchema, example: examples[tool.name] } } },
    responses: {
      200: response("Completed citation receipt.", fields({
        schema_version: { type: "string", enum: [RECEIPT_SCHEMA] }, tool: { type: "string", enum: [tool.name] }, input: { type: "object" },
        sources: array(source), result: ref(output[tool.name]), not_tested: strings,
        receipt_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      })),
      400: response("Invalid input. No Apify tool event.", ref("Error")),
      401: response("Worker API key authentication failed.", ref("Error")),
      402: response("Payment required or settlement unconfirmed. Receipt withheld.", ref("Error")),
      500: response("Internal error.", ref("Error")),
      502: response("Required upstream response unavailable. No Apify tool event.", ref("Error")),
      504: response("Upstream deadline exceeded. No Apify tool event.", ref("Error")),
    },
  },
}]));

const spec = {
  openapi: "3.0.2",
  info: { title: "CitePulse MCP", version: "1.0.0", description: "Verify, discover and audit academic citations using official metadata APIs." },
  servers: [{ url: "/" }],
  security: [{ Bearer: [] }, { ApiKey: [] }, { RapidApiProxy: [] }, { PaymentSignature: [] }, {}],
  paths: {
    ...paths,
    "/health": { get: { operationId: "health", security: [], responses: { 200: response("Service readiness.", { type: "object" }) } } },
    "/openapi.json": { get: { operationId: "openapi", security: [], responses: { 200: response("OpenAPI document.", { type: "object" }) } } },
  },
  components: { schemas, securitySchemes: {
    Bearer: { type: "http", scheme: "bearer" },
    ApiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
    RapidApiProxy: { type: "apiKey", in: "header", name: "X-RapidAPI-Proxy-Secret" },
    PaymentSignature: { type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE" },
  } },
};

const path = new URL("../openapi.json", import.meta.url);
const text = `${JSON.stringify(spec, null, 2)}\n`;
if (process.argv.includes("--check")) {
  if (await Bun.file(path).text() !== text) {
    console.error("openapi.json is stale. Run bun run openapi:generate.");
    process.exitCode = 1;
  }
} else {
  await Bun.write(path, text);
}
