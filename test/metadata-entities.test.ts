import { expect, test } from "bun:test";
import { runTool } from "../packages/core/src/index.ts";
import { crossref, datacite, DOI, fixtures, openalex } from "./fixtures.ts";

type Registry = "crossref" | "openalex" | "datacite";
const registries: Registry[] = ["crossref", "openalex", "datacite"];
const venue = "Revista de Física";

function isolatedVenue(source: Registry, indexed: string, title?: string) {
  return fixtures((url) => {
    if (url.hostname === "api.crossref.org") {
      if (url.pathname === "/works" && url.searchParams.has("filter")) return Response.json({ message: { items: [] } });
      if (url.pathname === `/works/${DOI}`) return source === "crossref"
        ? Response.json({ message: { ...crossref, "container-title": [indexed], ...(title ? { title: [title] } : {}) } }) : new Response(null, { status: 404 });
    }
    if (url.hostname === "api.openalex.org" && url.pathname === `/works/doi:${DOI}`) return source === "openalex"
      ? Response.json({ ...openalex, ...(title ? { title } : {}), primary_location: { ...openalex.primary_location, source: { display_name: indexed } } }) : new Response(null, { status: 404 });
    if (url.hostname === "api.datacite.org" && url.pathname === `/dois/${DOI}`) return source === "datacite"
      ? Response.json({ data: { ...datacite, attributes: { ...datacite.attributes, ...(title ? { titles: [{ title }] } : {}), container: { title: indexed } } } }) : new Response(null, { status: 404 });
    throw new Error(`Unexpected venue fixture route: ${url.hostname}${url.pathname}`);
  });
}

for (const source of registries) {
  for (const indexed of [venue, "Revista de F&iacute;sica", "Revista de F&#237;sica", "Revista de F&#xED;sica"]) {
    test(`${source}: equivalent venue ${indexed}`, async () => {
      const receipt = await runTool("verify_doi_and_citation", { doi: DOI, venue }, { fetchImpl: isolatedVenue(source, indexed) });
      expect(receipt.result).toMatchObject({ status: "complete", verdict: "verified", match: "doi", is_retracted: false,
        canonical: { doi: DOI, venue }, field_status: { venue: "match" }, metrics: { venue_similarity: 1 },
        source_results: registries.map((name) => ({ source: name, candidates: name === source ? 1 : 0, matched_doi: name === source })),
      });
    });
  }
  test(`${source}: different venue remains a mismatch`, async () => {
    const different = "Journal of Botany";
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, venue }, { fetchImpl: isolatedVenue(source, different) });
    expect(receipt.result).toMatchObject({ status: "complete", verdict: "mismatch", match: "doi",
      canonical: { doi: DOI, venue: different }, field_status: { venue: "mismatch" }, metrics: { venue_similarity: 0 } });
  });
  test(`${source}: equivalent title named reference`, async () => {
    const title = "Café citations";
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, title, venue }, { fetchImpl: isolatedVenue(source, venue, "Caf&eacute; citations") });
    expect(receipt.result).toMatchObject({ status: "complete", verdict: "verified", match: "doi",
      canonical: { doi: DOI, title, venue }, field_status: { title: "match", venue: "match" }, metrics: { title_similarity: 1, venue_similarity: 1 } });
  });
}

for (const [indexed, expected] of [
  ["Series A &amp; B", "Series A & B"],
  ["Series &frac12;", "Series ½"],
  ["Series &NotEqualTilde;", "Series \u2242\u0338"],
  ["Series &amp;iacute;", "Series &iacute;"],
  ["Series &amp;lt;em&amp;gt;", "Series &lt;em&gt;"],
  ["Series <em>A</em> &lt;B&gt;", "Series A <B>"],
  ["Series &notARealEntity;", "Series &notARealEntity;"],
  ["Series F&iacute sica", "Series F&iacute sica"],
  ["Series A&nbsp;B", "Series A B"],
  ["Series &#0;", "Series &#0;"],
  ["Series &#1114112;", "Series &#1114112;"],
  ["Series &CounterClockwiseContourIntegral;", "Series ∳"],
] as const) {
  test(`venue decoder single pass: ${indexed}`, async () => {
    const receipt = await runTool("verify_doi_and_citation", { doi: DOI, venue: expected }, { fetchImpl: isolatedVenue("crossref", indexed) });
    expect(receipt.result).toMatchObject({ status: "complete", verdict: "verified", match: "doi", canonical: { doi: DOI, venue: expected },
      field_status: { venue: "match" }, metrics: { venue_similarity: 1 } });
  });
}

test("Crossref subtitle and publisher use the same plain-text decoding", async () => {
  const fetchImpl = fixtures((url) => {
    if (url.hostname === "api.crossref.org" && url.pathname === `/works/${DOI}`) {
      return Response.json({ message: { ...crossref, title: ["Café citations"], subtitle: ["R&eacute;sum&eacute;"], publisher: "Press &Eacute;lan" } });
    }
    if (url.hostname === "api.crossref.org" && url.pathname === "/works" && url.searchParams.has("filter")) return Response.json({ message: { items: [] } });
    if (url.hostname === "api.openalex.org" && url.pathname === `/works/doi:${DOI}`) return new Response(null, { status: 404 });
    if (url.hostname === "api.datacite.org" && url.pathname === `/dois/${DOI}`) return new Response(null, { status: 404 });
    throw new Error(`Unexpected publisher fixture route: ${url.hostname}${url.pathname}`);
  });
  const title = "Café citations: Résumé";
  const receipt = await runTool("verify_doi_and_citation", { doi: DOI, title }, { fetchImpl });
  expect(receipt.result).toMatchObject({ status: "complete", verdict: "verified", canonical: { doi: DOI, title }, field_status: { title: "match" } });
  const canonical = (receipt.result as { canonical?: { bibtex?: string } }).canonical;
  expect(canonical?.bibtex?.includes("publisher = {Press Élan}")).toBe(true);
});
