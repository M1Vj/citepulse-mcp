import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson, runTool, USER_AGENT, type ToolName } from "../packages/core/src/index.ts";
import { Upstream } from "../packages/core/src/upstream.ts";
import { runSingleActorMode } from "../apps/apify-actor/src/main.ts";
import { openAlexDoiBatch } from "../packages/core/src/sources.ts";
import { arxivEntry, arxivFeed, crossref, datacite, DOI, fixtures, openalex, TITLE, WORK_ID } from "./fixtures.ts";

test("canonical receipt is stable across equivalent DOI inputs and fixed metadata", async () => {
  const fetchImpl = fixtures();
  const receipt = await runTool("verify_doi_and_citation", { doi: `https://doi.org/${DOI.toUpperCase()}` }, { fetchImpl });
  const second = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl });
  expect(receipt).toEqual(second);
  expect(receipt.schema_version).toBe("citepulse_receipt_v1");
  const { receipt_sha256, ...payload } = receipt;
  expect(receipt_sha256).toBe(createHash("sha256").update(canonicalJson(payload)).digest("hex"));
  expect(canonicalJson({ z: 4, 10: "ten", 2: "two", a: { z: 1, a: [2, 1] } })).toBe('{"10":"ten","2":"two","a":{"a":[2,1],"z":1},"z":4}');
  expect(receipt.not_tested).toContain("full_text_or_claim_grounding");
  if (receipt.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
  expect(receipt.result.canonical?.apa).toBe("García, A.-M., & Tan, K. (2022). Café citations & reproducible science. Journal of Citations, 3(2), 100-108. https://doi.org/10.1234/fixture");
  expect(receipt.result.canonical?.bibtex).toBe([
    "@article{garcia2022cafe,", "  title = {{Café citations \\& reproducible science}},", "  author = {García, Ana-Maria and Tan, Kai},",
    "  year = {2022},", "  journal = {Journal of Citations},", "  volume = {3},", "  number = {2},", "  pages = {100--108},",
    "  publisher = {Example Press},", "  doi = {10.1234/fixture}", "}",
  ].join("\n"));
});

test("reports normalized title and surname overlap and signed year delta", async () => {
  const receipt = await runTool("verify_doi_and_citation", {
    doi: DOI, title: "CAFE CITATIONS: REPRODUCIBLE SCIENCE", authors: ["Garcia, A. M.", "Jane Incorrect"], year: 2025, venue: "Wrong Journal",
  }, { fetchImpl: fixtures() });
  expect(receipt.result).toMatchObject({
    verdict: "mismatch", is_retracted: false,
    metrics: { title_similarity: 1, author_surname_overlap: 0.5, year_delta: -3 },
    field_status: { title: "match", authors: "mismatch", year: "mismatch", venue: "mismatch" },
  });
});

test("title-only matching searches every registry and disambiguates with author and year", async () => {
  const other = { ...datacite, id: "10.1234/unrelated", attributes: { ...datacite.attributes, doi: "10.1234/unrelated", publicationYear: 2024 } };
  const fetchImpl = fixtures((url) => url.pathname === "/dois" ? Response.json({ data: [other, datacite] }) : undefined);
  const receipt = await runTool("verify_doi_and_citation", { title: TITLE, year: 2022, authors: ["Ana-Maria García"] }, { fetchImpl });
  expect(receipt.result).toMatchObject({ verdict: "verified", match: "title", canonical: { doi: DOI }, source_results: [
    { source: "crossref", candidates: 1, matched_doi: true }, { source: "openalex", candidates: 1, matched_doi: true },
    { source: "datacite", candidates: 2, matched_doi: true },
  ] });
  const ambiguous = await runTool("verify_doi_and_citation", { title: TITLE }, { fetchImpl });
  expect(ambiguous.result).toMatchObject({ verdict: "ambiguous", match: "ambiguous_title", canonical: null });
});

test("batch uses a single OpenAlex DOI request and preserves successful items when one lookup fails", async () => {
  const calls: URL[] = [];
  const unavailable = "10.1234/unavailable";
  const fetchImpl = fixtures((url) => {
    if (url.hostname === "api.openalex.org" && url.pathname === "/works") {
      expect(url.searchParams.get("filter")).toBe(`doi:${DOI}|${unavailable}`);
      return Response.json({ results: [openalex] });
    }
    if (url.pathname.endsWith(unavailable)) return new Response(null, { status: 504 });
  }, calls);
  const receipt = await runTool("check_reference_list", { references: [DOI, unavailable] }, { fetchImpl });
  expect(receipt.result).toMatchObject({ status: "partial", summary: { verified: 1, unavailable: 1 },
    references: [{ verdict: "verified" }, { status: "partial", verdict: "unavailable", not_tested: expect.arrayContaining(["crossref", "datacite"]) }],
  });
  expect(calls.filter((url) => url.hostname === "api.openalex.org")).toHaveLength(1);
  expect(calls.some((url) => url.pathname === `/works/${DOI}`)).toBe(false);
});

test("a DataCite gateway timeout preserves a verified DOI with untested registry evidence", async () => {
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl: fixtures((url) =>
    url.hostname === "api.datacite.org" ? new Response(null, { status: 504 }) : undefined) });
  expect(receipt.result).toMatchObject({ status: "partial", verdict: "verified", canonical: { doi: DOI } });
  expect(receipt.not_tested).toContain("datacite");
  expect(receipt.not_tested).toContain("datacite_timeout");
});

test("normalizes Vancouver names and DOI punctuation and preserves the DOI in BibTeX", async () => {
  const doi = "10.1007/978-3-319-24574-4_28";
  const receipt = await runTool("verify_doi_and_citation", { doi: `https://doi.org/${doi}.,;`, authors: ["LeCun Y", "Bengio Y", "Hinton GE"] },
    { fetchImpl: fixtures((url) => url.pathname === `/works/${doi}` ? Response.json({ message: {
      ...crossref, DOI: doi, title: ["Deep {Learning"], subtitle: ["Methods"], author: [
        { given: "Yann", family: "LeCun" }, { given: "Yoshua", family: "Bengio" }, { given: "Geoffrey E.", family: "Hinton" },
      ],
    } }) : undefined) });
  expect(receipt.result).toMatchObject({
    verdict: "verified", metrics: { author_surname_overlap: 1 },
    canonical: { title: "Deep {Learning: Methods", doi },
  });
  if (receipt.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
  const bibtex = receipt.result.canonical?.bibtex;
  expect(bibtex).toContain(`doi = {${doi}}`);
  expect(bibtex).toContain("Deep \\textbraceleft{}Learning: Methods");
});

test.each(["withdrawal", "removal", "retraction", "retracted"])("Crossref update-to records recognize %s", async (type) => {
  const fetchImpl = fixtures((url) => url.hostname === "api.crossref.org" && url.pathname === `/works/${DOI}` ?
    Response.json({ message: { ...crossref, "update-to": [{ DOI: "10.1234/other", type }] } }) : undefined);
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl });
  expect(receipt.result).toMatchObject({ verdict: "retracted" });
});

test("batch consults Crossref for a metadata mismatch and recognizes OpenAlex removal evidence", async () => {
  const calls: URL[] = [];
  const removed = "10.1234/removed";
  const fetchImpl = fixtures((url) => url.searchParams.get("filter")?.startsWith("doi:") ? Response.json({
    results: [{ ...openalex, publication_year: 2020 }, { ...openalex, id: "https://openalex.org/W123457",
      doi: `https://doi.org/${removed}`, type: "removal" }],
  }) : undefined, calls);
  const receipt = await runTool("check_reference_list", { references: [{ doi: DOI, year: 2022 }, removed] }, { fetchImpl });
  expect(receipt.result).toMatchObject({ references: [
    { verdict: "verified", field_status: { year: "match" } },
    { verdict: "retracted", is_retracted: true },
  ] });
  expect(calls.some((url) => url.hostname === "api.crossref.org" && url.pathname === `/works/${DOI}`)).toBe(true);
  expect(calls.some((url) => url.searchParams.get("filter") === `updates:${removed}`)).toBe(true);
});

test("an audit with zero usable item outcomes fails operationally", async () => {
  const fetchImpl = fixtures(() => new Response(null, { status: 504 }));
  await expect(runTool("check_reference_list", { references: [DOI] }, { fetchImpl })).rejects.toMatchObject({ status: 502 });
});

test("DOI-only 404s are indexed misses and DataCite can verify a dataset independently", async () => {
  const missing = await runTool("verify_doi_and_citation", { doi: "10.1234/missing" }, { fetchImpl: fixtures() });
  expect(missing.result).toMatchObject({ verdict: "not_found", match: "doi_not_found", is_retracted: null, canonical: null });
  const fetchImpl = fixtures((url) => (url.pathname !== "/works" && url.hostname === "api.crossref.org") || url.hostname === "api.openalex.org"
    ? new Response(null, { status: 404 }) : undefined);
  const found = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl });
  expect(found.result).toMatchObject({ verdict: "verified", canonical: { doi: DOI, apa: expect.stringContaining("[Data set]") } });
});

test("OpenAlex retraction takes precedence over metadata mismatches", async () => {
  const fetchImpl = fixtures((url) => url.hostname === "api.openalex.org" ? Response.json({ ...openalex, is_retracted: true }) : undefined);
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI, year: 2001 }, { fetchImpl });
  expect(receipt.result).toMatchObject({ verdict: "retracted", is_retracted: true, field_status: { year: "mismatch" },
    retraction_evidence: { indexed_flag: true, crossref_retraction_notice: null } });
});

test("Crossref notice flags the target work only and resolves an OpenAlex negative flag", async () => {
  const calls: URL[] = [];
  const fetchImpl = fixtures((url) => url.searchParams.has("filter") ? Response.json({ message: { items: [
    { DOI: "10.1234/notice", "update-to": [{ DOI, type: "retraction" }] },
  ] } }) : undefined, calls);
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl });
  expect(receipt.result).toMatchObject({ verdict: "retracted", retraction_evidence: { indexed_flag: false, crossref_retraction_notice: true } });
  expect(calls.find((url) => url.searchParams.has("filter"))?.searchParams.get("filter")).toBe(`updates:${DOI}`);

  const nonTarget = fixtures((url) => url.searchParams.has("filter") ? Response.json({ message: { items: [
    { DOI, "update-to": [{ DOI: "10.1234/other", type: "retraction" }, { DOI, type: "correction" }] },
  ] } }) : undefined);
  const second = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl: nonTarget });
  expect(second.result).toMatchObject({ verdict: "verified", is_retracted: false });
});

test("search deduplicates DOI and versioned arXiv aliases and carries bibliographic records", async () => {
  const calls: URL[] = [];
  const fetchImpl = fixtures((url) => {
    if (url.hostname === "api.openalex.org") {
      return Response.json({ results: [{ ...openalex, doi: "https://doi.org/10.48550/arXiv.2210.01234" }] });
    }
    if (url.hostname === "export.arxiv.org") return new Response(arxivFeed(arxivEntry));
    return undefined;
  }, calls);
  const receipt = await runTool("search_papers_structured", { query: "citation science", limit: 2 }, { fetchImpl });
  expect(receipt.result).toMatchObject({ counts_by_source: { crossref: 1, arxiv: 1, openalex: 1 }, papers: [
    { title: TITLE, doi: DOI, arxiv_id: "2210.01234", citation_count: 18, open_access_pdf_url: "https://papers.example/fixture.pdf" },
  ] });
  expect(calls.find((url) => url.hostname === "export.arxiv.org")?.searchParams.get("max_results")).toBe("2");
});

test("search deduplicates titles without IDs and preserves conflicting registered DOIs", async () => {
  const alternate = { ...crossref, DOI: "10.1234/alternate" };
  const fetchImpl = fixtures((url) => {
    if (url.hostname === "export.arxiv.org") return new Response(arxivFeed(arxivEntry.replace(`<arxiv:doi>${DOI}</arxiv:doi>`, "")));
    if (url.hostname === "api.crossref.org") return Response.json({ message: { items: [crossref, alternate] } });
    return undefined;
  });
  const receipt = await runTool("search_papers_structured", { query: "café", limit: 5 }, { fetchImpl });
  expect(receipt.result).toMatchObject({ papers: [{ doi: DOI, arxiv_id: "2210.01234" }, { doi: "10.1234/alternate", arxiv_id: null }] });
});

test("graph requests the correct directional filters and computes year-on-year velocity", async () => {
  const calls: URL[] = [];
  const fetchImpl = fixtures((url) => {
    if (url.searchParams.get("filter") === `cited_by:${WORK_ID}`) return Response.json({ results: [
      { ...openalex, id: "https://openalex.org/W10", title: "A prior work", cited_by_count: 42 },
    ] });
    if (url.searchParams.get("filter") === `cites:${WORK_ID}`) return Response.json({ results: [
      { ...openalex, id: "https://openalex.org/W20", title: "A later work", cited_by_count: 4 },
    ] });
    return undefined;
  }, calls);
  const receipt = await runTool("citation_graph_expand", { openalex_id: `https://openalex.org/${WORK_ID}`, limit: 1 }, { fetchImpl });
  expect(receipt.result).toMatchObject({ status: "found", work: { openalex_id: WORK_ID, citation_count: 18 }, referenced_count: 2,
    referenced_works: [{ openalex_id: "W10" }], citing_works: [{ openalex_id: "W20" }],
    citation_velocity: { latest_reported_year: 2025, latest_year_citations: 6, previous_year_citations: 4, year_over_year_delta: 2, year_over_year_percent: 50 },
  });
  expect(calls.filter((url) => url.pathname === "/works").map((url) => url.searchParams.get("per_page"))).toEqual(["1", "1"]);
  const missing = await runTool("citation_graph_expand", { doi: "10.1234/missing" }, { fetchImpl: fixtures() });
  expect(missing.result).toMatchObject({ status: "not_found", citation_velocity: null });
});

test("audit validates the entire batch and serializes Crossref fallback", async () => {
  const calls: URL[] = [];
  await expect(runTool("check_reference_list", { references: [DOI, {}, DOI] }, { fetchImpl: fixtures(undefined, calls) }))
    .rejects.toMatchObject({ status: 400 });
  expect(calls).toHaveLength(0);
  const ids = Array.from({ length: 25 }, (_, index) => `10.1234/test${index}`);
  let active = 0;
  let max = 0;
  const fetchImpl = fixtures(async (url) => {
    if (url.hostname !== "api.crossref.org") return undefined;
    max = Math.max(max, ++active);
    await Bun.sleep(1);
    active--;
    return new Response(null, { status: 404 });
  });
  const receipt = await runTool("check_reference_list", { references: ids }, { fetchImpl });
  expect(max).toBe(1);
  if (receipt.tool !== "check_reference_list") throw new Error("Wrong receipt tool");
  expect(receipt.result.summary.not_found).toBe(25);
  expect(receipt.result.references.map(({ claim, index, flags }) => [claim.doi, index, flags[0]]))
    .toEqual(ids.map((id, index) => [id, index, "potentially_fabricated_reference"]));
});

test("audit flags mismatches and retractions with a single ordered receipt", async () => {
  const result = await runTool("check_reference_list", { references: [
    { doi: DOI, authors: ["Jane Incorrect"], year: 2021 }, "10.1234/missing",
  ] }, { fetchImpl: fixtures((url) => url.searchParams.get("filter")?.startsWith("doi:") ?
    Response.json({ results: [{ ...openalex, is_retracted: true }] }) : undefined) });
  expect(result.result).toMatchObject({ total: 2, summary: { verified: 0, mismatch: 0, not_found: 1, retracted: 1 }, references: [
    { index: 0, flags: ["year_mismatch", "author_mismatch", "retracted_reference"] }, { index: 1, flags: ["potentially_fabricated_reference"] },
  ] });
});

test.each<[ToolName, unknown]>([
  ["verify_doi_and_citation", { doi: "https://127.0.0.1/private" }],
  ["verify_doi_and_citation", { doi: "https://doi.org/10.1234/a/%2e%2e/paper" }],
  ["verify_doi_and_citation", { doi: "https://doi.org/10.99999/%2E," }],
  ["verify_doi_and_citation", { doi: "https://doi.org/10.99999/a/%2E," }],
  ["verify_doi_and_citation", { doi: "https://doi.org/10.99999/demo%2G" }],
  ["verify_doi_and_citation", { doi: DOI, authors: [] }],
  ["verify_doi_and_citation", { year: 2024 }],
  ["search_papers_structured", { query: "test", limit: 26 }],
  ["citation_graph_expand", { openalex_id: "W1", doi: DOI }],
  ["citation_graph_expand", { openalex_id: "https://host.invalid/W1" }],
  ["check_reference_list", { references: Array.from({ length: 26 }, () => DOI) }],
])("rejects invalid parameters for %s before any upstream call", async (tool, input) => {
  const calls: URL[] = [];
  await expect(runTool(tool, input, { fetchImpl: fixtures(undefined, calls) })).rejects.toMatchObject({ status: 400 });
  expect(calls).toHaveLength(0);
});

test("polite 429/503 retries preserve allowlisted hosts, headers and source-specific credentials", async () => {
  const counts = new Map<string, number>();
  const fetchImpl = fixtures((url, init) => {
    const headers = new Headers(init.headers);
    expect(headers.get("User-Agent")).toBe(USER_AGENT);
    expect(init.redirect).toBe("manual");
    expect(init.method).toBe("GET");
    expect(headers.get("Authorization")).toBe(url.hostname === "api.openalex.org" ? "Bearer fixture-key" : null);
    expect(url.searchParams.get("mailto")).toBe(url.hostname === "api.crossref.org" ? "fixtures@example.invalid" : null);
    const times = (counts.get(url.hostname) ?? 0) + 1;
    counts.set(url.hostname, times);
    if (times === 1 && url.hostname !== "api.openalex.org") {
      return new Response(null, { status: url.hostname === "api.crossref.org" ? 429 : 503, headers: { "Retry-After": "0" } });
    }
    return undefined;
  });
  const receipt = await runTool("search_papers_structured", { query: "10.1234/citation?x=https://private.invalid" }, {
    fetchImpl, openAlexApiKey: "fixture-key", crossrefMailto: "fixtures@example.invalid",
  });
  expect(counts).toEqual(new Map([["api.openalex.org", 1], ["export.arxiv.org", 2], ["api.crossref.org", 2]]));
  expect(receipt).toHaveProperty("receipt_sha256");
}, 9000);

test("Crossref shares FIFO across tools and honors Retry-After for up to three attempts", async () => {
  const attempts: { label: string; time: number }[] = [];
  let first = 0;
  const fetchImpl = fixtures((url) => {
    const label = url.pathname;
    expect(url.searchParams.get("mailto")).toBe("contact@m1vj.com");
    attempts.push({ label, time: Date.now() });
    if (label === "/works/first" && first++ < 2) {
      return new Response(null, { status: 429, headers: { "Retry-After": first === 1 ? "1" : "0" } });
    }
    return Response.json({});
  });
  const create = () => new Upstream({ fetchImpl }, AbortSignal.timeout(5000), Date.now() + 5000);
  await Promise.all([create().json("crossref", "/works/first"), create().json("crossref", "/works/second")]);
  expect(attempts.map(({ label }) => label)).toEqual([
    "/works/first", "/works/first", "/works/first", "/works/second",
  ]);
  expect(attempts[1]!.time - attempts[0]!.time).toBeGreaterThanOrEqual(995);
});

test("Crossref retains its shared permit until a cancelled fetch settles", async () => {
  let finishCancelled!: (response: Response) => void;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  const attempts: string[] = [];
  const fetchImpl = fixtures((url) => {
    attempts.push(url.pathname);
    if (url.pathname === "/works/cancelled") {
      return new Promise<Response>((resolve) => { finishCancelled = resolve; started(); });
    }
    return Response.json({});
  });
  const cancel = new AbortController();
  const first = new Upstream({ fetchImpl }, cancel.signal, Date.now() + 4000).json("crossref", "/works/cancelled");
  await firstStarted;
  cancel.abort();
  await expect(first).rejects.toMatchObject({ status: 504 });
  const next = new Upstream({ fetchImpl }, AbortSignal.timeout(4000), Date.now() + 4000).json("crossref", "/works/next");
  try {
    await Bun.sleep(150);
    expect(attempts).toEqual(["/works/cancelled"]);
  } finally {
    finishCancelled(new Response(null, { status: 502 }));
    await next;
  }
  expect(attempts).toEqual(["/works/cancelled", "/works/next"]);
});

test("arXiv serves queued searches in FIFO order and drops an expired queue entry", async () => {
  const seen: (string | null)[] = [];
  const fetchImpl = fixtures((url) => {
    seen.push(url.searchParams.get("search_query"));
    return new Response(arxivFeed());
  });
  const query = (id: string, budget: number) => new Upstream({ fetchImpl }, AbortSignal.timeout(budget), Date.now() + budget)
    .text("arxiv", "/api/query", { search_query: id });
  const first = query("first", 4500);
  const expired = query("expired", 100);
  const last = query("last", 7500);
  await expect(expired).rejects.toMatchObject({ status: 504 });
  await Promise.all([first, last]);
  expect(seen).toEqual(["first", "last"]);
}, 8500);

const PUNCT_IDS = ["10.99999/demo.", "10.99999/demo;", "10.99999/demo,", "10.99999/demo"];
const PUNCT_WIRE = ["10.99999/demo.", "10.99999/demo%3B", "10.99999/demo%2C", "10.99999/demo"];
function punctPaper(id: string) {
  return { ...openalex, id: "https://openalex.org/W" + (90001 + PUNCT_IDS.indexOf(id)), doi: "https://doi.org/" + id };
}
function punctFixtures(calls: URL[] = []) {
  return fixtures((url) => {
    const host = url.hostname;
    const i = PUNCT_WIRE.findIndex(p => host === "api.crossref.org" ? url.pathname === "/works/" + p :
      host === "api.datacite.org" ? url.pathname === "/dois/" + p :
      host === "api.openalex.org" && url.pathname === "/works/doi:" + p);
    if (i >= 0) {
      const id = PUNCT_IDS[i]!;
      if (host === "api.crossref.org") return Response.json({ message: { ...crossref, DOI: id } });
      if (host === "api.datacite.org") return Response.json({ data: { ...datacite, id, attributes: { ...datacite.attributes, doi: id } } });
      return Response.json(punctPaper(id));
    }
    if (host === "api.openalex.org" && url.pathname === "/works") {
      const requested = (url.searchParams.get("filter") ?? "").slice(4).split("|");
      return Response.json({ results: PUNCT_IDS.filter(id => requested.includes(id)).map(punctPaper) });
    }
    return undefined;
  }, calls);
}

const ESCAPED_DOT = "https://doi.org/10.99999/demo%2E";
const LITERAL_ESCAPE = "10.99999/demo%2e";
const LITERAL_WIRE = "10.99999/demo%252e";
const LITERAL_INPUT = "https://doi.org/10.99999/demo%252E";
const ACTOR_CASES = [
  { label: "original four identities", inputs: [PUNCT_IDS[1]!, PUNCT_IDS[2]!, PUNCT_IDS[0]!, PUNCT_IDS[3]!, ESCAPED_DOT], ids: [PUNCT_IDS[1]!, PUNCT_IDS[2]!, PUNCT_IDS[0]!, PUNCT_IDS[3]!, PUNCT_IDS[0]!], batchIds: [PUNCT_IDS[1]!, PUNCT_IDS[0]!, PUNCT_IDS[3]!] },
  { label: "literal escaped fourth", inputs: [PUNCT_IDS[1]!, PUNCT_IDS[2]!, PUNCT_IDS[0]!, LITERAL_INPUT, ESCAPED_DOT], ids: [PUNCT_IDS[1]!, PUNCT_IDS[2]!, PUNCT_IDS[0]!, LITERAL_ESCAPE, PUNCT_IDS[0]!], batchIds: [PUNCT_IDS[1]!, PUNCT_IDS[0]!, LITERAL_ESCAPE] },
];
const actorWire = (id: string) => id === LITERAL_ESCAPE ? LITERAL_WIRE : PUNCT_WIRE[PUNCT_IDS.indexOf(id)]!;
const actorPaper = (id: string) => id === LITERAL_ESCAPE ? { ...openalex, id: "https://openalex.org/W90005", doi: "https://doi.org/" + LITERAL_WIRE } : punctPaper(id);
function actorPunctFixtures(calls: URL[] = []) {
  const base = punctFixtures();
  return fixtures((url, init) => {
    const host = url.hostname;
    const filter = url.searchParams.get("filter");
    if (host === "api.openalex.org" && url.pathname === "/works" && filter?.startsWith("doi:")) {
      const requested = filter.slice(4).split("|");
      const rows = [...PUNCT_IDS, LITERAL_ESCAPE].filter(id => requested.includes(id)).map(actorPaper);
      rows.push(actorPaper(PUNCT_IDS[2]!)); // unsolicited comma record, never a batch key
      return Response.json({ results: rows });
    }
    if (host === "api.crossref.org" && url.pathname === "/works/" + LITERAL_WIRE) return Response.json({ message: { ...crossref, DOI: LITERAL_ESCAPE } });
    if (host === "api.datacite.org" && url.pathname === "/dois/" + LITERAL_WIRE) return Response.json({ data: { ...datacite, id: LITERAL_ESCAPE, attributes: { ...datacite.attributes, doi: LITERAL_ESCAPE } } });
    if (host === "api.openalex.org" && url.pathname === "/works/doi:" + LITERAL_WIRE) return Response.json(actorPaper(LITERAL_ESCAPE));
    return base(url, init);
  }, calls);
}
async function pushedPunctActorReceipt(tool: "verify_doi_and_citation" | "check_reference_list", args: object, calls: URL[]) {
  const actions: string[] = [];
  const charges: { eventName: string; count: number }[] = [];
  const pushed: Awaited<ReturnType<typeof runSingleActorMode>>[] = [];
  const fixture = actorPunctFixtures(calls);
  const receipt = await runSingleActorMode({ input: { tool, arguments: args },
    fetchImpl: async (url, init) => { actions.push("fetch"); return fixture(url, init); },
    charge: async ({ eventName, count }) => { actions.push("charge"); charges.push({ eventName, count }); return { chargedCount: 1 }; },
    pushData: async (item) => { actions.push("push"); pushed.push(item); },
  });
  expect(actions.length).toBeGreaterThan(2);
  expect(actions.slice(0, -2).every(a => a === "fetch")).toBe(true);
  expect(actions.slice(-2)).toEqual(["charge", "push"]);
  expect(charges).toEqual([{ eventName: tool === "verify_doi_and_citation" ? "citation-verify" : "reference-list-audit", count: 1 }]);
  expect(pushed).toEqual([receipt]);
  expect(pushed[0]).toBe(receipt);
  return receipt;
}
const lookupPaths = (wire: string) => ["api.crossref.org/works/" + wire, "api.openalex.org/works/doi:" + wire, "api.datacite.org/dois/" + wire].sort();

test("single Actor pushes exact DOI identities and escaped repeat", async () => {
  const singles = new Map<string, string>(ACTOR_CASES.flatMap(({ inputs, ids }) => inputs.map((input, i) => [input, ids[i]!] as const)));
  expect(singles.size).toBe(6);
  for (const [input, id] of singles) {
    const calls: URL[] = [];
    const r = await pushedPunctActorReceipt("verify_doi_and_citation", { doi: input }, calls);
    if (r.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
    expect(r.input.doi).toBe(id);
    expect(r.result).toMatchObject({ status: "complete", verdict: "verified", canonical: { doi: id }, source_results: [{ matched_doi: true }, { matched_doi: true }, { matched_doi: true }] });
    const paths = calls.filter(u => u.pathname.startsWith("/works/") || u.pathname.startsWith("/dois/")).map(u => u.hostname + u.pathname).sort();
    expect(paths).toEqual(lookupPaths(actorWire(id)));
  }
});

for (const { label, inputs, ids, batchIds } of ACTOR_CASES) {
  test("list Actor pushes ordered distinct identities: " + label, async () => {
    const calls: URL[] = [];
    const r = await pushedPunctActorReceipt("check_reference_list", { references: inputs.map(doi => ({ doi })) }, calls);
    if (r.tool !== "check_reference_list") throw new Error("Wrong receipt tool");
    expect(r.input.references.map(ref => ref.doi)).toEqual(ids);
    expect(r.result.status).toBe("complete");
    expect(r.result.total).toBe(5);
    expect(r.result.summary).toEqual({ verified: 5, mismatch: 0, not_found: 0, retracted: 0, ambiguous: 0, unavailable: 0 });
    expect(r.result.references.map(row => row.index)).toEqual([0, 1, 2, 3, 4]);
    expect(r.result.references.map(row => [row.claim.doi, row.canonical?.doi, row.verdict])).toEqual(ids.map(id => [id, id, "verified"]));
    expect(new Set(r.result.references.map(row => row.canonical?.doi)).size).toBe(4);
    expect(r.result.references.every(row => row.source_results.some(s => s.source === "openalex" && s.matched_doi === true))).toBe(true);
    expect(calls.filter(u => u.hostname === "api.openalex.org" && u.pathname === "/works").map(u => u.searchParams.get("filter"))).toEqual(["doi:" + batchIds.join("|")]);
    expect(calls.map(u => u.hostname + u.pathname).sort()).toEqual(["api.openalex.org/works", ...lookupPaths(PUNCT_WIRE[2]!)].sort());
    const map = await openAlexDoiBatch(new Upstream({ fetchImpl: actorPunctFixtures() }, AbortSignal.timeout(5000), Date.now() + 5000), batchIds);
    expect([...map.keys()].sort()).toEqual([...batchIds].sort());
    for (const id of batchIds) expect(map.get(id)?.doi).toBe(id);
    expect(map.has(PUNCT_IDS[2]!)).toBe(false);
  });
}

test.each<[number,number]>([[0,3],[3,0]])("Actor never charges or pushes a wrong-suffix DOI from all registries", async (requestIndex, returnedIndex) => {
  const id = PUNCT_IDS[requestIndex]!, path = PUNCT_WIRE[requestIndex]!, wrong = PUNCT_IDS[returnedIndex]!;
  const calls: URL[] = [], actions: string[] = [];
  const fetchImpl = fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === "/works/" + path) return Response.json({ message: { ...crossref, DOI: wrong } });
    if (url.hostname === "api.datacite.org" && url.pathname === "/dois/" + path) return Response.json({ data: { ...datacite, id: wrong, attributes: { ...datacite.attributes, doi: wrong } } });
    if (url.hostname === "api.openalex.org" && url.pathname === "/works/doi:" + path) return Response.json(punctPaper(wrong));
  }, calls);
  await expect(runSingleActorMode({ input: { tool: "verify_doi_and_citation", arguments: { doi: id } }, fetchImpl,
    charge: async () => { actions.push("charge"); return { chargedCount: 1 }; }, pushData: async () => { actions.push("push"); },
  })).rejects.toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
  expect(actions).toEqual([]);
  expect(calls.map(u => u.hostname + u.pathname).sort()).toEqual(lookupPaths(path));
});

test("preserves structured and escaped DOI suffix punctuation in exact registry lookups", async () => {
  for (const [input, id] of [
    ["10.99999/demo.", PUNCT_IDS[0]!],
    ["https://doi.org/10.99999/demo%2E,", PUNCT_IDS[0]!],
    ["10.99999/demo;", PUNCT_IDS[1]!],
    ["10.99999/demo,", PUNCT_IDS[2]!],
  ] as const) {
    const calls: URL[] = [];
    const receipt = await runTool("verify_doi_and_citation", { doi: input }, { fetchImpl: punctFixtures(calls) });
    expect(receipt.result).toMatchObject({ verdict: "verified", canonical: { doi: id }, source_results: [{ matched_doi: true }, { matched_doi: true }, { matched_doi: true }] });
    const path = PUNCT_WIRE[PUNCT_IDS.indexOf(id)]!;
    expect(calls.some(u => u.hostname === "api.crossref.org" && u.pathname === "/works/" + path)).toBe(true);
    expect(calls.some(u => u.hostname === "api.datacite.org" && u.pathname === "/dois/" + path)).toBe(true);
    expect(calls.some(u => u.hostname === "api.openalex.org" && u.pathname === "/works/doi:" + path)).toBe(true);
    if (receipt.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
    if (id.endsWith(".")) {
      const locator = receipt.result.canonical!.apa!.split(" ").at(-1)!;
      expect(locator).toBe("https://doi.org/10.99999/demo%2E");
      const roundTrip = await runTool("verify_doi_and_citation", { doi: locator }, { fetchImpl: punctFixtures() });
      expect(roundTrip.result).toMatchObject({ verdict: "verified", canonical: { doi: id } });
    }
  }
});

test("preserves ordered punctuated references and routes comma outside batch filters", async () => {
  const calls: URL[] = [];
  const refs = [{ doi: PUNCT_IDS[0]! }, { doi: "https://doi.org/10.99999/demo%2E" }, { doi: PUNCT_IDS[1]! }, { doi: PUNCT_IDS[2]! }, { doi: PUNCT_IDS[3]! }];
  const receipt = await runTool("check_reference_list", { references: refs }, { fetchImpl: punctFixtures(calls) });
  if (receipt.tool !== "check_reference_list") throw new Error("Wrong receipt tool");
  const ids = [PUNCT_IDS[0], PUNCT_IDS[0], PUNCT_IDS[1], PUNCT_IDS[2], PUNCT_IDS[3]];
  expect(receipt.result.references.map(r => [r.claim.doi, r.canonical?.doi, r.verdict])).toEqual(ids.map(id => [id, id, "verified"]));
  const batch = calls.filter(u => u.hostname === "api.openalex.org" && u.pathname === "/works");
  expect(batch.map(u => u.searchParams.get("filter"))).toEqual(["doi:" + [PUNCT_IDS[0],PUNCT_IDS[1],PUNCT_IDS[3]].join("|")]);
  expect(calls.some(u => u.hostname === "api.openalex.org" && u.pathname === "/works/doi:" + PUNCT_WIRE[2])).toBe(true);
});

test.each<[number,number]>([[0,3],[3,0]])("never verifies a different DOI suffix returned by all registries", async (requestIndex, returnedIndex) => {
  const id = PUNCT_IDS[requestIndex]!, path = PUNCT_WIRE[requestIndex]!, wrong = PUNCT_IDS[returnedIndex]!;
  const fetchImpl = fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === "/works/" + path) return Response.json({ message: { ...crossref, DOI: wrong } });
    if (url.hostname === "api.datacite.org" && url.pathname === "/dois/" + path) return Response.json({ data: { ...datacite, id: wrong, attributes: { ...datacite.attributes, doi: wrong } } });
    if (url.hostname === "api.openalex.org" && url.pathname === "/works/doi:" + path) return Response.json(punctPaper(wrong));
  });
  await expect(runTool("verify_doi_and_citation", { doi: id }, { fetchImpl })).rejects.toMatchObject({ status: 502, code: "UPSTREAM_UNAVAILABLE" });
});

test.each<[number,boolean]>([[3,false],[0,true]])("matches a retraction notice only against the exact punctuated DOI", async (noticeIndex, retracted) => {
  const id = PUNCT_IDS[0]!;
  const base = punctFixtures();
  const fetchImpl = fixtures((url, init) =>
    url.hostname === "api.crossref.org" && url.pathname === "/works" && url.searchParams.get("filter") === "updates:" + id
      ? Response.json({ message: { items: [{ "update-to": [{ DOI: PUNCT_IDS[noticeIndex]!, type: "retraction" }] }] } })
      : base(url, init));
  const receipt = await runTool("verify_doi_and_citation", { doi: id }, { fetchImpl });
  expect(receipt.result).toMatchObject({ verdict: retracted ? "retracted" : "verified", canonical: { doi: id }, retraction_evidence: { crossref_retraction_notice: retracted } });
});

test("decodes a resolver URL once and retains literal suffix escapes through all registries", async () => {
  const id = "10.99999/demo%2e", wire = "10.99999/demo%252e", input = "https://doi.org/10.99999/demo%252E";
  const calls: URL[] = [];
  const fetchImpl = fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === "/works/" + wire) return Response.json({ message: { ...crossref, DOI: id } });
    if (url.hostname === "api.datacite.org" && url.pathname === "/dois/" + wire) return Response.json({ data: { ...datacite, id, attributes: { ...datacite.attributes, doi: id } } });
    if (url.hostname === "api.openalex.org" && url.pathname === "/works/doi:" + wire) return Response.json({ ...openalex, doi: input });
  }, calls);
  const receipt = await runTool("verify_doi_and_citation", { doi: input }, { fetchImpl });
  if (receipt.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
  expect(receipt.result).toMatchObject({ verdict: "verified", canonical: { doi: id }, source_results: [{ matched_doi: true }, { matched_doi: true }, { matched_doi: true }] });
  const paths = calls.filter(u => u.pathname.startsWith("/works/") || u.pathname.startsWith("/dois/")).map(u => u.hostname + u.pathname).sort();
  expect(paths).toEqual(["api.crossref.org/works/" + wire, "api.datacite.org/dois/" + wire, "api.openalex.org/works/doi:" + wire].sort());
  const locator = receipt.result.canonical!.apa!.split(" ").at(-1)!;
  expect(locator).toBe("https://doi.org/" + wire);
  const roundTrip = await runTool("verify_doi_and_citation", { doi: locator }, { fetchImpl });
  expect(roundTrip.result).toMatchObject({ verdict: "verified", canonical: { doi: id } });
});
