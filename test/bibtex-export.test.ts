import { expect, test } from "bun:test";
import { publicPaper, type Paper } from "../packages/core/src/paper.ts";
import { makeReceipt } from "../packages/core/src/receipt.ts";
import { assembleBibtexCorpus } from "../apps/cli/src/bibtex-export.ts";

type PublicPaper = ReturnType<typeof publicPaper>;
function work(title: string, family: string, doi?: string, extra: Partial<Paper> = {}): PublicPaper {
  return publicPaper({ source: "crossref", title, authors: [{ name: family, family }], year: 2024,
    kind: "article", venue: "Fictional Journal", ...(doi ? { doi } : {}), ...extra });
}
function verification(paper: PublicPaper | null, verdict = "verified", status = "complete", is_retracted: boolean | null = false) {
  return { status, verdict, match: paper?.doi ? "doi" : paper ? "title" : "no_close_title", is_retracted,
    metrics: { title_similarity: null, author_surname_overlap: null, year_delta: null, venue_similarity: null },
    field_status: { title: "not_claimed", authors: "not_claimed", year: "not_claimed", venue: "not_claimed" },
    canonical: paper, retraction_evidence: { indexed_flag: is_retracted, crossref_retraction_notice: null },
    source_results: ["crossref", "openalex", "datacite"].map(source => ({ source, candidates: paper ? 1 : null, matched_doi: paper?.doi ? true : null })) };
}
function verifyReceipt(paper: PublicPaper | null, verdict = "verified", status = "complete", is_retracted: boolean | null = false) {
  return makeReceipt({ tool: "verify_doi_and_citation", input: paper?.doi ? { doi: paper.doi } : { title: paper?.title ?? "Fictional unavailable work" },
    sources: ["crossref", "openalex", "datacite"], result: verification(paper, verdict, status, is_retracted),
    not_tested: ["full_text_or_claim_grounding"] });
}
function searchReceipt(papers: PublicPaper[]) {
  return makeReceipt({ tool: "search_papers_structured", input: { query: "Fictional query", limit: papers.length },
    sources: ["openalex", "arxiv", "crossref"], result: { status: "complete", papers, counts_by_source: { openalex: papers.length, arxiv: 0, crossref: 0 } },
    not_tested: ["retraction_screening"] });
}
const canonicalPath = "/result/canonical";
const one = (receipt: unknown, path = canonicalPath) => assembleBibtexCorpus({ receipts: [receipt], select: [{ receipt: 0, path }] });
function bodyWithKey(bibtex: string, key: string) { return bibtex.replace(/^(@[a-z]+\{)[^,]+,/, (_, prefix: string) => prefix + key + ","); }
const entries = (bibtex: string) => bibtex.trimEnd().split("\n\n");

test("selects all six supported paths, with no implicit selection", async () => {
  const a = work("Selected verification", "Alpha", "10.99999/a"), b = work("Selected reference", "Beta", "10.99999/b");
  const c = work("Selected search", "Gamma", "10.99999/c"), d = work("Selected graph work", "Delta", "10.99999/d");
  const e = work("Selected referenced work", "Epsilon", "10.99999/e"), f = work("Selected citing work", "Zeta", "10.99999/f");
  const omitted = work("Unselected record", "Other", "10.99999/omitted");
  const audit = await makeReceipt({ tool: "check_reference_list", input: { references: [{ doi: omitted.doi }, { doi: b.doi }] },
    sources: ["crossref", "openalex", "datacite"], result: { status: "complete", total: 2,
      summary: { verified: 2, mismatch: 0, not_found: 0, retracted: 0, ambiguous: 0, unavailable: 0 },
      references: [omitted, b].map((paper, index) => ({ index, claim: { doi: paper.doi }, flags: [], ...verification(paper), not_tested: ["full_text_or_claim_grounding"] })) },
    not_tested: ["full_text_or_claim_grounding"] });
  const search = await searchReceipt([omitted, c]);
  const graph = await makeReceipt({ tool: "citation_graph_expand", input: { id: d.doi, limit: 2 }, sources: ["openalex"],
    result: { status: "found", work: d, referenced_count: 2, referenced_works: [e, omitted], citing_works: [f, omitted], citation_velocity: null },
    not_tested: ["citation_relevance_or_quality"] });
  const receipts = [await verifyReceipt(a), audit, search, graph];
  const select = [{ receipt: 0, path: canonicalPath }, { receipt: 1, path: "/result/references/1/canonical" }, { receipt: 2, path: "/result/papers/1" },
    { receipt: 3, path: "/result/work" }, { receipt: 3, path: "/result/referenced_works/0" }, { receipt: 3, path: "/result/citing_works/0" }];
  const before = JSON.stringify(receipts), result = await assembleBibtexCorpus({ receipts, select });
  expect(result.schema_version).toBe("citepulse_bibtex_export_v1");
  expect(result.key_scheme).toBe("stable-v1");
  expect(result.mappings).toHaveLength(6);
  expect(entries(result.bibtex)).toHaveLength(6);
  expect(result.bibtex).not.toContain("Unselected record");
  for (const [index, paper] of [a, b, c, d, e, f].entries()) {
    expect(result.mappings[index]).toMatchObject(select[index]!);
    expect(entries(result.bibtex)[index]).toBe(bodyWithKey(paper.bibtex!, result.mappings[index]!.stable_key));
  }
  expect(result.mappings[2]!.evidence).toMatchObject({ status: "complete", verdict: "unassessed", is_retracted: null, not_tested: ["retraction_screening"] });
  expect(result.mappings[3]!.evidence.verdict).toBe("unassessed");
  expect(JSON.stringify(receipts)).toBe(before);
});

test("repeated same records collapse while every selection remains mapped", async () => {
  const paper = work("Same fictional paper", "Alpha", "10.99999/repeat");
  const result = await assembleBibtexCorpus({ receipts: [await verifyReceipt(paper), await verifyReceipt(paper)], select: [
    { receipt: 0, path: canonicalPath }, { receipt: 1, path: canonicalPath }, { receipt: 0, path: canonicalPath }] });
  expect(result.mappings).toHaveLength(3);
  expect(entries(result.bibtex)).toHaveLength(1);
  expect(new Set(result.mappings.map(m => m.stable_key)).size).toBe(1);
});

test("repeated selections preserve mappings up to the limit and reject overflow", async () => {
  const receipts = [await verifyReceipt(work("Fictional paper", "Alpha"))];
  const select = Array(256).fill({ receipt: 0, path: canonicalPath });
  const result = await assembleBibtexCorpus({ receipts, select });
  expect(result.mappings).toHaveLength(256);
  expect(entries(result.bibtex)).toHaveLength(1);
  await expect(assembleBibtexCorpus({ receipts, select: [...select, select[0]] })).rejects.toThrow("256 selections");
});

test("repeated large evidence cannot amplify a small selection list into excessive output", async () => {
  const paper = work("Example", "Alpha");
  const receipt = await makeReceipt({ tool: "verify_doi_and_citation", input: { title: paper.title },
    sources: ["crossref"], result: verification(paper), not_tested: ["文".repeat(200_000)] });
  expect((await one(receipt)).mappings).toHaveLength(1);
  const select = Array(8).fill({ receipt: 0, path: canonicalPath });
  await expect(assembleBibtexCorpus({ receipts: [receipt], select })).rejects.toThrow("4 MiB");
});

test("actual distinct CJK records have distinct export keys despite legacy collision", async () => {
  const a = work("漢字論文甲", "山田", "10.99999/example-a"), b = work("中文論文乙", "王", "10.99999/example-b");
  expect(a.bibtex).toContain("@article{work2024citation,");
  expect(b.bibtex).toContain("@article{work2024citation,");
  const result = await assembleBibtexCorpus({ receipts: [await verifyReceipt(a), await verifyReceipt(b)], select: [
    { receipt: 0, path: canonicalPath }, { receipt: 1, path: canonicalPath }] });
  expect(result.mappings[0]!.legacy_key).toBe("work2024citation");
  expect(result.mappings[1]!.legacy_key).toBe("work2024citation");
  expect(result.mappings[0]!.stable_key).not.toBe(result.mappings[1]!.stable_key);
  expect(entries(result.bibtex)).toEqual([bodyWithKey(a.bibtex!, result.mappings[0]!.stable_key), bodyWithKey(b.bibtex!, result.mappings[1]!.stable_key)]);
});

test("anonymous undated distinct works retain distinct metadata keys", async () => {
  const a = work("研究甲", "", undefined, { authors: [], year: undefined }), b = work("研究乙", "", undefined, { authors: [], year: undefined });
  expect(a.bibtex).toContain("@article{workndcitation,");
  expect(b.bibtex).toContain("@article{workndcitation,");
  const result = await assembleBibtexCorpus({ receipts: [await verifyReceipt(a), await verifyReceipt(b)], select: [
    { receipt: 0, path: canonicalPath }, { receipt: 1, path: canonicalPath }] });
  expect(result.mappings[0]!.stable_key).not.toBe(result.mappings[1]!.stable_key);
  expect(entries(result.bibtex)).toHaveLength(2);
});

test("preserves bibliography bytes except header key, including ordinary Latin and escaping", async () => {
  const paper = work("Café & Cœurs", "García", "10.99999/latin", { authors: [{ name: "Ana García", given: "Ana", family: "García" }], volume: "2", issue: "3", pages: "10–20" });
  const receipt = await verifyReceipt(paper), before = JSON.stringify(receipt);
  const result = await one(receipt);
  expect(entries(result.bibtex)[0]).toBe(bodyWithKey(paper.bibtex!, result.mappings[0]!.stable_key));
  expect(result.mappings[0]!.receipt_sha256).toBe(receipt.receipt_sha256);
  expect(JSON.stringify(receipt)).toBe(before);
  expect(receipt.result.canonical?.apa).toBe(paper.apa);
});

test("rehashed titles must agree exactly with the escaped title of the issued entry", async () => {
  const p = work("中文 C# & 50% {a_b} \\ $ ^ ~", "Alpha", "10.99999/title");
  expect((await one(await verifyReceipt(p))).bibtex).toContain("中文 C\\#");
  for (const changed of [
    { ...p, title: p.title.replace("C#", "C++") },
    { ...p, bibtex: p.bibtex!.replace("中文", "English") },
    { ...p, title: p.title + "\nextra" },
  ]) {
    await expect(one(await verifyReceipt(changed))).rejects.toThrow("Indexed title");
    await expect(one(await searchReceipt([changed]), "/result/papers/0")).rejects.toThrow("Indexed title");
  }
});

test("same known identity stable separately, conflicting bodies fail together", async () => {
  const first = await verifyReceipt(work("Fictional original", "Alpha", "10.99999/same"));
  const revised = await verifyReceipt(work("Fictional corrected", "Alpha", "10.99999/same"));
  const a = await one(first), b = await one(revised);
  expect(a.mappings[0]!.stable_key).toBe(b.mappings[0]!.stable_key);
  expect(a.bibtex).not.toBe(b.bibtex);
  await expect(assembleBibtexCorpus({ receipts: [first, revised], select: [{ receipt: 0, path: canonicalPath }, { receipt: 1, path: canonicalPath }] })).rejects.toThrow();
});

test("keys stable across selection order", async () => {
  const receipts = await Promise.all([verifyReceipt(work("Fictional alpha", "Same", "10.99999/one")), verifyReceipt(work("Fictional beta", "Same", "10.99999/two"))]);
  const forward = await assembleBibtexCorpus({ receipts, select: [{ receipt: 0, path: canonicalPath }, { receipt: 1, path: canonicalPath }] });
  const reverse = await assembleBibtexCorpus({ receipts, select: [{ receipt: 1, path: canonicalPath }, { receipt: 0, path: canonicalPath }] });
  expect(reverse.mappings.map(m => m.stable_key)).toEqual(forward.mappings.map(m => m.stable_key).reverse());
  expect(entries(reverse.bibtex)).toEqual(entries(forward.bibtex).reverse());
});

test("rejects stale digest and rehashed unsupported receipt schema", async () => {
  const r = await searchReceipt([work("Fictional valid paper", "Alpha", "10.99999/valid")]);
  await expect(one({ ...r, result: { ...r.result, status: "partial" } }, "/result/papers/0")).rejects.toThrow();
  const { receipt_sha256: _digest, ...rest } = r;
  const other = await makeReceipt({ ...rest, schema_version: "citepulse_receipt_v2" });
  await expect(one(other, "/result/papers/0")).rejects.toThrow();
});

test("rejects unsupported selection paths and receipt indices", async () => {
  const r = await searchReceipt([work("Fictional valid paper", "Alpha", "10.99999/valid")]);
  for (const path of [canonicalPath, "/result/papers/-1", "/result/papers/1", "/result/papers/0.5", "/result/papers/00", "/result/papers/0/title"]) await expect(one(r, path)).rejects.toThrow();
  for (const index of [-1, 1, 0.5]) await expect(assembleBibtexCorpus({ receipts: [r], select: [{ receipt: index, path: "/result/papers/0" }] })).rejects.toThrow();
});

test("null or unavailable canonical is never exported even with a valid digest", async () => {
  const paper = work("Fictional unavailable record", "Alpha", "10.99999/valid");
  for (const record of [null, paper]) await expect(one(await verifyReceipt(record, "unavailable", "partial", null))).rejects.toThrow();
  await expect(one(await verifyReceipt(null, "not_found"))).rejects.toThrow();
});

test("rejects malformed, unbalanced or multiple entries with valid digests", async () => {
  const paper = work("Fictional valid paper", "Alpha", "10.99999/valid");
  for (const bibtex of [null, "not a BibTeX entry", "@article{broken,\n  title = {{Fictional}}", paper.bibtex + "\n" + paper.bibtex, "@article{broken,\n  title = {{Fictional}\n}"]) {
    await expect(one(await verifyReceipt({ ...paper, bibtex }))).rejects.toThrow();
  }
});

test("explicit retracted selection keeps positive warning, ignores unselected receipt", async () => {
  const receipt = await verifyReceipt(work("Fictional retracted paper", "Alpha", "10.99999/retracted"), "retracted", "complete", true);
  const result = await assembleBibtexCorpus({ receipts: [receipt, { deliberately: "not a receipt" }], select: [{ receipt: 0, path: canonicalPath }] });
  expect(result.mappings).toHaveLength(1);
  expect(result.mappings[0]!.evidence).toMatchObject({ verdict: "retracted", is_retracted: true, status: "complete" });
  expect(result.mappings[0]!.warning).toContain("retraction");
});

test("ordinary verified result with unknown retraction stays unknown, partial mismatch stays mismatch", async () => {
  const paper = work("Fictional indexed paper", "Alpha", "10.99999/valid");
  const unknown = await verifyReceipt(paper, "verified", "complete", null);
  const selected = await one(unknown);
  expect(selected.mappings[0]!.evidence).toMatchObject({ status: "complete", verdict: "verified", is_retracted: null, not_tested: ["full_text_or_claim_grounding"] });
  const mismatch = await one(await verifyReceipt(paper, "mismatch", "partial", null));
  expect(mismatch.mappings[0]!.evidence).toMatchObject({ verdict: "mismatch", status: "partial", is_retracted: null });
});

test("no selection, out-of-range or inconsistent reference index fails without partial output", async () => {
  const p = work("Fictional A", "Alpha", "10.99999/a");
  const r = await verifyReceipt(p);
  await expect(assembleBibtexCorpus({ receipts: [r], select: [] })).rejects.toThrow();
  const audit = await makeReceipt({ tool: "check_reference_list", input: { references: [{ doi: p.doi }] }, sources: ["crossref"],
    result: { status: "complete", references: [{ index: 1, ...verification(p), not_tested: [] }] }, not_tested: [] });
  await expect(assembleBibtexCorpus({ receipts: [r, audit], select: [{ receipt: 0, path: canonicalPath }, { receipt: 1, path: "/result/references/0/canonical" }] })).rejects.toThrow();
});

test("valid digest cannot disguise a different DOI, arXiv identifier or issued year", async () => {
  const p = work("Fictional selected paper", "Alpha", "10.99999/a");
  const changedBody = p.bibtex!.replace("doi = {10.99999/a}", "doi = {10.99999/b}");
  const missingBodyDoi = p.bibtex!.replace(/,\n  doi = \{10\.99999\/a\}/, "");
  for (const paper of [{ ...p, bibtex: changedBody }, { ...p, doi: null }, { ...p, bibtex: missingBodyDoi }, { ...p, year: 2025 }]) {
    await expect(one(await verifyReceipt(paper))).rejects.toThrow();
  }
  const arxiv = work("Fictional preprint", "Alpha", undefined, { kind: "preprint", arxivId: "2401.12345" });
  await expect(one(await verifyReceipt({ ...arxiv, arxiv_id: "2401.54321" }))).rejects.toThrow();
  await expect(one(await verifyReceipt({ ...arxiv, arxiv_id: null }))).rejects.toThrow();
  expect((await one(await verifyReceipt(arxiv))).mappings).toHaveLength(1);
  const braces = work("Fictional braces", "Alpha", "10.99999/abc{def}");
  expect((await one(await verifyReceipt(braces))).bibtex).toContain("doi = {10.99999/abc\\textbraceleft{}def\\textbraceright{}}");
});

test("stable-v1 keys stay compatible across exporter revisions", async () => {
  const vectors = [
    [{ doi: "10.99999/frozen" }, "cpv1_454e0c0c292f076f98589f7e0f5b412d2c6d5eade70a3d65d21c04e19ab9f8a2"],
    [{ arxivId: "2401.12345" }, "cpv1_d2965b1f14c48d63f47a8b31840bb57e07868401789e127ac85316abc744f66b"],
    [{ openAlexId: "W123456" }, "cpv1_d9036873bae86821532d8a69ddd55c10b2560c50b0c58cb5f327f3b80015ff59"],
    [{}, "cpv1_c58e2639ab18d7db7376dde8dc48ec01c7f06695e5a0ce4e74977505b56be994"],
  ] as const;
  for (const [ids, key] of vectors) {
    const receipt = await verifyReceipt(work("Frozen vector", "Alpha", undefined, ids));
    expect((await one(receipt)).mappings[0]!.stable_key).toBe(key);
  }
});

test("exact identifier namespaces and priority determine stable keys", async () => {
  const a = work("Fictional arxiv record", "Alpha", undefined, { kind: "preprint", arxivId: "2401.12345" });
  const o = work("Fictional OA record", "Alpha", undefined, { openAlexId: "W123456" });
  const both = work("Fictional both IDs", "Alpha", "10.99999/priority", { arxivId: "2401.12345", openAlexId: "W123456" });
  const later = work("Fictional revised OA", "Alpha", "10.99999/priority", { openAlexId: "W654321" });
  const results = await Promise.all([a, o, both, later].map(async paper => one(await verifyReceipt(paper))));
  const keys = results.map(out => out.mappings[0]!.stable_key);
  expect(new Set(keys.slice(0, 3)).size).toBe(3);
  expect(keys[2]).toBe(keys[3]);
});
test("ordinary ASCII legacy collisions also get different explicit export keys", async () => {
  const a = work("Shared wording alpha", "Same", "10.99999/alpha"), b = work("Shared wording beta", "Same", "10.99999/beta");
  expect(a.bibtex).toContain("@article{same2024shared,");
  expect(b.bibtex).toContain("@article{same2024shared,");
  const result = await assembleBibtexCorpus({ receipts: [await verifyReceipt(a), await verifyReceipt(b)], select: [
    {receipt:0,path:canonicalPath},{receipt:1,path:canonicalPath}] });
  expect(result.mappings[0]!.stable_key).not.toBe(result.mappings[1]!.stable_key);
});
test("nonfinite malformed JSON-derived data is an invalid receipt", async () => {
  const r = await verifyReceipt(work("Fictional A", "Alpha", "10.99999/fixture"));
  await expect(one({...r, result:{...r.result, extra:Infinity}})).rejects.toThrow();
});

test("rehashed contradictory retraction evidence is rejected for verification and audit", async () => {
  const paper=work("Fictional A","Alpha","10.99999/retraction");
  const bad={...verification(paper,"verified","complete",false),retraction_evidence:{indexed_flag:true,crossref_retraction_notice:false}};
  const r=await makeReceipt({tool:"verify_doi_and_citation",input:{doi:paper.doi},sources:["crossref"],result:bad,not_tested:[]});
  await expect(one(r)).rejects.toThrow();
  const audit=await makeReceipt({tool:"check_reference_list",input:{references:[{doi:paper.doi}]},sources:["crossref"],result:{status:"complete",references:[{index:0,...bad,not_tested:[]}]},not_tested:[]});
  await expect(one(audit,"/result/references/0/canonical")).rejects.toThrow();
  for (const [indexed_flag,crossref_retraction_notice,is_retracted] of [[null,null,null],[false,null,false],[null,false,false],[true,false,true],[false,true,true]] as const) {
    const result={...verification(paper,is_retracted===true?"retracted":"verified","complete",is_retracted),retraction_evidence:{indexed_flag,crossref_retraction_notice}};
    const receipt=await makeReceipt({tool:"verify_doi_and_citation",input:{doi:paper.doi},sources:["crossref"],result,not_tested:[]});
    expect((await one(receipt)).mappings[0]!.evidence.is_retracted).toBe(is_retracted);
  }
  const malformed=await makeReceipt({tool:"verify_doi_and_citation",input:{doi:paper.doi},sources:["crossref"],result:{...verification(paper),retraction_evidence:{indexed_flag:"false",crossref_retraction_notice:null}},not_tested:[]});
  await expect(one(malformed)).rejects.toThrow();
});
test("year matches issued renderer and falls within the indexed contract", async () => {
  for(const year of [0,-1,10000])await expect(one(await verifyReceipt(work("Fictional A","Alpha","10.99999/year",{year})))).rejects.toThrow();
  for(const year of [undefined,1,9999])expect((await one(await verifyReceipt(work("Fictional A","Alpha","10.99999/year",{year})))).mappings).toHaveLength(1);
});
test("malformed issued identifier namespaces are refused without renormalizing valid exact identifiers", async () => {
  for(const doi of ["https://doi.org/10.99999/example","10.99999/../example","10.99999/invalid space","not-a-doi","10.99999/"+ "a".repeat(512)]) {
    await expect(one(await verifyReceipt(work("Fictional A","Alpha",doi)))).rejects.toThrow();
  }
  for(const arxivId of ["arxiv:2401.12345","2401.12345v2","not-an-arxiv"]) {
    await expect(one(await verifyReceipt(work("Fictional A","Alpha",undefined,{arxivId})))).rejects.toThrow();
  }
  for(const openAlexId of ["https://openalex.org/W123456","W0","w123456","not-an-oa"]) {
    await expect(one(await verifyReceipt(work("Fictional A","Alpha",undefined,{openAlexId})))).rejects.toThrow();
  }
  const punctuation=work("Fictional suffix","Alpha","10.99999/exact.");
  const stable=await one(await verifyReceipt(punctuation));expect(stable.bibtex).toContain("doi = {10.99999/exact.}");
  const other=await one(await verifyReceipt(work("Fictional suffix","Alpha","10.99999/exact")));
  expect(stable.mappings[0]!.stable_key).not.toBe(other.mappings[0]!.stable_key);
});
