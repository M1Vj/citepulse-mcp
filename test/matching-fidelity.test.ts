import { expect, test } from "bun:test";
import { runTool } from "../packages/core/src/index.ts";
import { deduplicate, type Paper } from "../packages/core/src/paper.ts";
import { crossref, datacite, DOI, fixtures, openalex } from "./fixtures.ts";

const LANGUAGE_CONTEXT = (marker: string) =>
  `A fictional comparative study of efficient methods for learning and evaluating ${marker} across educational research environments`;
function languageFixtures(entries: { doi: string; title: string }[]) {
  const records = entries.map(({ doi, title }) => ({ ...crossref, DOI: doi, title: [title] }));
  return fixtures((url) => {
    if (url.hostname === "api.crossref.org") {
      if (url.pathname === "/works") return Response.json({ message: { items: url.searchParams.has("filter") ? [] : records } });
      const record = records.find((item) => url.pathname === `/works/${item.DOI}`);
      return record ? Response.json({ message: record }) : new Response(null, { status: 404 });
    }
    if (url.hostname === "api.openalex.org") return url.pathname === "/works"
      ? Response.json({ results: [] }) : new Response(null, { status: 404 });
    if (url.hostname === "api.datacite.org") return url.pathname === "/dois"
      ? Response.json({ data: [] }) : new Response(null, { status: 404 });
    throw new Error(`Unexpected title fixture host: ${url.hostname}`);
  });
}

test.each<[string, string]>([
  ["C++", "C#"], ["C#", "C++"], ["C++", "C"], ["C", "C++"],
  ["migration from C++ to C#", "migration from C# to C++"],
  ["comparison of C and C++", "comparison of C++ and C"],
  ["C#based", "C-based"], ["C++based", "C-based"], ["F#minor", "F minor"],
  ["中文C++研究", "中文C#研究"], ["C++与C#", "C++与C++"],
  ["中文C与C++", "中文C++与C"], ["言語Ｆ＃入門", "言語F入門"],
  ["примерC++кода", "примерC#кода"], ["تجربةC#بحث", "تجربةC++بحث"],
  ["中文.NET研究", "中文NET研究"], [".NET与NET", "NET与.NET"],
])("title evidence distinguishes %s from %s even in long context", async (claimed, indexed) => {
  const fetchImpl = languageFixtures([{ doi: DOI, title: LANGUAGE_CONTEXT(indexed) }]);
  const byDoi = await runTool("verify_doi_and_citation", { doi: DOI, title: LANGUAGE_CONTEXT(claimed) }, { fetchImpl });
  expect(byDoi.result).toMatchObject({ verdict: "mismatch", match: "doi", canonical: { doi: DOI }, field_status: { title: "mismatch" } });
  const byTitle = await runTool("verify_doi_and_citation", { title: LANGUAGE_CONTEXT(claimed) }, { fetchImpl });
  expect(byTitle.result).toMatchObject({ verdict: "not_found", match: "no_close_title", canonical: null });
});

test.each<[string, string]>([
  [LANGUAGE_CONTEXT("C++"), LANGUAGE_CONTEXT("C++")],
  [LANGUAGE_CONTEXT("C++based"), LANGUAGE_CONTEXT("C++-based")],
  [LANGUAGE_CONTEXT("Ｆ＃minor"), LANGUAGE_CONTEXT("F# minor")],
  ["Cafe citations", "Café citations"],
  ["中文Ｃ＋＋研究", "中文 C++ 研究"], ["C++与C#", "C++ 与 C#"],
  ["言語Ｆ＃入門", "言語 F# 入門"], ["中文．ＮＥＴ研究", "中文 .NET 研究"],
  ["Music++ research", "Music# research"], ["Éc++ research", "Éc# research"],
  ["A.network analysis", "A network analysis"], ["2C++ study", "2C# study"],
])("title evidence accepts equivalent %s and %s", async (claimed, indexed) => {
  const fetchImpl = languageFixtures([{ doi: DOI, title: indexed }]);
  const byDoi = await runTool("verify_doi_and_citation", { doi: DOI, title: claimed }, { fetchImpl });
  expect(byDoi.result).toMatchObject({ verdict: "verified", match: "doi", canonical: { doi: DOI }, field_status: { title: "match" } });
  const byTitle = await runTool("verify_doi_and_citation", { title: claimed }, { fetchImpl });
  expect(byTitle.result).toMatchObject({ verdict: "verified", match: "title", canonical: { doi: DOI }, field_status: { title: "match" } });
});

test("exact language-title match beats competing marker but tied distinct DOIs remain ambiguous", async () => {
  const wanted = LANGUAGE_CONTEXT("C++");
  const other = "10.1234/other-language";
  const distinct = await runTool("verify_doi_and_citation", { title: wanted }, { fetchImpl: languageFixtures([
    { doi: other, title: LANGUAGE_CONTEXT("C#") }, { doi: DOI, title: wanted },
  ]) });
  expect(distinct.result).toMatchObject({ verdict: "verified", match: "title", canonical: { doi: DOI } });
  for (const entries of [[{ doi: other, title: wanted }, { doi: DOI, title: wanted }], [{ doi: DOI, title: wanted }, { doi: other, title: wanted }]]) {
    const tied = await runTool("verify_doi_and_citation", { title: wanted }, { fetchImpl: languageFixtures(entries) });
    expect(tied.result).toMatchObject({ verdict: "ambiguous", match: "ambiguous_title", canonical: null });
  }
});

const abbreviation = "full_family_name_agreement_for_abbreviated_author_match";
const authorIdentity = "author_identity_disambiguation";
function familyFixtures(families: string[], retracted = false, partial = false) {
  return fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === `/works/${DOI}`) return Response.json({ message: { ...crossref, author: families.map(family => ({ given: "Ana", family })) } });
    if (url.hostname === "api.openalex.org" && url.pathname === `/works/doi:${DOI}`) return Response.json({ ...openalex, is_retracted: retracted, authorships: families.map(family => ({ author: { display_name: `${family}, Ana` } })) });
    if (url.hostname === "api.datacite.org" && url.pathname === `/dois/${DOI}`) return partial ? new Response(null, { status: 504 }) : Response.json({ data: { ...datacite, attributes: { ...datacite.attributes, creators: families.map(familyName => ({ givenName: "Ana", familyName })) } } });
    return undefined;
  });
}
test("standalone compound families match before given-name parsing", async () => {
  for (const family of ["de la Cruz", "van der Meer", "García Márquez"]) {
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, authors: [family] }, { fetchImpl: familyFixtures([family]) });
    expect(receipt.result).toMatchObject({ verdict: "verified", metrics: { author_surname_overlap: 1 }, field_status: { authors: "match" } });
    expect(receipt.not_tested).toContain(authorIdentity);
    expect(receipt.not_tested).not.toContain(abbreviation);
  }
});

test("explicit family and given name do not become one compound surname", async () => {
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Lee, Kim"] }, { fetchImpl: familyFixtures(["Lee-Kim"]) });
  expect(receipt.result).toMatchObject({ verdict: "mismatch", metrics: { author_surname_overlap: 0 }, field_status: { authors: "mismatch" } });
});

test("exact compound surname checks do not treat distinct known families as abbreviated matches", async () => {
  const fetchImpl = familyFixtures(["García Márquez"]);
  for (const [author, verdict, overlap, field] of [
    ["Garcia Marquez, A.", "verified", 1, "match"],
    ["López Márquez, A.", "mismatch", 0, "mismatch"],
    ["Pérez, A.", "mismatch", 0, "mismatch"],
  ] as const) {
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, authors: [author] }, { fetchImpl });
    expect(receipt.result).toMatchObject({ verdict, metrics: { author_surname_overlap: overlap }, field_status: { authors: field } });
    expect(receipt.not_tested).toContain(authorIdentity);
    expect(receipt.not_tested).not.toContain(abbreviation);
  }
});
test("a unique abbreviated surname is qualified, ambiguous or consumed families cannot be reused", async () => {
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Márquez, A."] }, { fetchImpl: familyFixtures(["García Márquez"]) });
  expect(receipt.result).toMatchObject({ verdict: "verified", metrics: { author_surname_overlap: 1 }, field_status: { authors: "match" } });
  expect(receipt.not_tested).toContain(abbreviation);
  expect(receipt.not_tested).toContain(authorIdentity);
  const ambiguous = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Márquez, A."] }, { fetchImpl: familyFixtures(["García Márquez", "López Márquez"]) });
  expect(ambiguous.result).toMatchObject({ verdict: "mismatch", metrics: { author_surname_overlap: 0 }, field_status: { authors: "mismatch" } });
  expect(ambiguous.not_tested).not.toContain(abbreviation);
  const consumed = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Márquez, A.", "Garcia Marquez, B."] }, { fetchImpl: familyFixtures(["García Márquez"]) });
  expect(consumed.result).toMatchObject({ verdict: "mismatch", metrics: { author_surname_overlap: 0.5 }, field_status: { authors: "mismatch" } });
  expect(consumed.not_tested).not.toContain(abbreviation);
});
test("surname qualification does not alter missing metadata, retraction, or partial source outcomes", async () => {
  const missing = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Márquez, A."] }, { fetchImpl: familyFixtures([]) });
  expect(missing.result).toMatchObject({ verdict: "mismatch", metrics: { author_surname_overlap: null }, field_status: { authors: "unavailable" } });
  expect(missing.not_tested).toContain("claimed_fields_without_indexed_metadata");
  expect(missing.not_tested).toContain(authorIdentity);
  expect(missing.not_tested).not.toContain(abbreviation);
  const noClaim = await runTool("verify_doi_and_citation", { doi: DOI }, { fetchImpl: familyFixtures([]) });
  expect(noClaim.result).toMatchObject({ verdict: "verified", metrics: { author_surname_overlap: null }, field_status: { authors: "not_claimed" } });
  expect(noClaim.not_tested).not.toContain(authorIdentity);
  expect(noClaim.not_tested).not.toContain(abbreviation);
  for (const [r, p, status, verdict] of [[true, false, "complete", "retracted"], [false, true, "partial", "verified"]] as const) {
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, authors: ["Márquez, A."] }, { fetchImpl: familyFixtures(["García Márquez"], r, p) });
    expect(receipt.result).toMatchObject({ status, verdict, field_status: { authors: "match" } });
    expect(receipt.not_tested).toContain(abbreviation);
    if (p) expect(receipt.not_tested).toContain("datacite_timeout");
  }
});

test("title-language guard preserves the existing normalized venue scoring path", async () => {
  const fetchImpl = fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === `/works/${DOI}`) {
      return Response.json({ message: { ...crossref, "container-title": ["C++ Research Proceedings"] } });
    }
    return undefined;
  });
  // Venue score keeps the pre-existing normalization contract, which is not exact venue identification.
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI, venue: "C# Research Proceedings" }, { fetchImpl });
  expect(receipt.result).toMatchObject({ metrics: { venue_similarity: 1 }, field_status: { venue: "match" } });
});

const work = (title: string, doi?: string): Paper => ({ source: "crossref", title, authors: [], kind: "article", ...(doi ? { doi } : {}) });

test("identifier-less title fallback keeps distinct language relations separate", () => {
  expect(deduplicate([work("中文C++研究"), work("中文C#研究")])).toHaveLength(2);
  expect(deduplicate([work("C++与C#"), work("C++与C++")])).toHaveLength(2);
  expect(deduplicate([work("中文.NET研究"), work("中文NET研究")])).toHaveLength(2);
  expect(deduplicate([work("中文Ｃ＋＋研究"), work("中文 C++ 研究")])).toHaveLength(1);
  expect(deduplicate([work("Migration from C++ to C#"), work("Migration from C# to C++")]).length).toBe(2);
  expect(deduplicate([work("F#minor research"), work("F minor research")]).length).toBe(2);
  expect(deduplicate([work("C++based research"), work("C++-based research")]).length).toBe(1);
});

test("title guard preserves shared identifier and distinct identifier grouping", () => {
  expect(deduplicate([work("C++ research", DOI), work("C# research", DOI)]).length).toBe(1);
  expect(deduplicate([work("C++ research", DOI), work("C++ research", "10.1234/other-language")]).length).toBe(2);
});

function permutations<T>(records: T[]): T[][] {
  if (!records.length) return [[]];
  return records.flatMap((record, index) =>
    permutations(records.filter((_, at) => at !== index)).map(rest => [record, ...rest]));
}

test("conflicting language titles behind the same DOI block weak fallback in every input order", () => {
  const first = work("C++ research", DOI);
  const second = work("C# research", DOI);
  const unlinked: Paper = { ...work("C# research"), publisher: "unlinked synthetic record" };
  for (const order of permutations([first, second, unlinked])) {
    const groups = deduplicate(order);
    expect(groups.length).toBe(2);
    expect(groups.filter(group => group.doi === DOI).length).toBe(1);
    expect(groups.find(group => group.doi === DOI)?.publisher).not.toBe("unlinked synthetic record");
    expect(groups.some(group => !group.doi && group.publisher === "unlinked synthetic record")).toBe(true);
  }
});

test("a transitive DOI and OpenAlex bridge cannot hide incompatible language evidence", () => {
  const first = work("C++ research", DOI);
  const second: Paper = { ...work("C# research"), openAlexId: "W987654" };
  const bridge: Paper = { ...work("C++ research", DOI), openAlexId: "W987654" };
  const unlinked: Paper = { ...work("C# research"), publisher: "unlinked synthetic record" };
  for (const order of permutations([first, second, bridge, unlinked])) {
    const groups = deduplicate(order);
    expect(groups.length).toBe(2);
    expect(groups.filter(group => group.doi === DOI && group.openAlexId === "W987654").length).toBe(1);
    expect(groups.find(group => group.doi === DOI)?.publisher).not.toBe("unlinked synthetic record");
    expect(groups.some(group => !group.doi && !group.openAlexId && group.publisher === "unlinked synthetic record")).toBe(true);
  }
});

test("compatible and title-missing shared-identifier peers still allow ordinary fallback", () => {
  const first = work("C++based research", DOI);
  const second = work("C++-based research", DOI);
  const blank = work("", DOI);
  const unlinked = work("C++-based research");
  for (const order of permutations([first, second, unlinked])) {
    expect(deduplicate(order).length).toBe(1);
  }
  expect(deduplicate([first, blank, unlinked]).length).toBe(1);
  expect(deduplicate([work("C++ research", DOI), work("C# research", DOI)]).length).toBe(1);
});
