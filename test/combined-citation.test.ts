import { expect, test } from "bun:test";
import { runTool } from "../packages/core/src/index.ts";
import { deduplicate, type Paper } from "../packages/core/src/paper.ts";
import { crossrefFind } from "../packages/core/src/sources.ts";
import { Upstream } from "../packages/core/src/upstream.ts";
import { crossref, fixtures } from "./fixtures.ts";

test("decoded metadata retains a punctuated DOI without absorbing an incompatible language peer", async () => {
  const doi = "10.99999/combined.";
  const locator = "https://doi.org/10.99999/combined%2E";
  const title = "Café research in C++";
  const fetchImpl = fixtures(url => {
    if (url.hostname === "api.crossref.org" && url.pathname === "/works/" + doi) {
      return Response.json({ message: { ...crossref, DOI: doi, title: ["Caf&eacute; research in C&plus;&plus;"] } });
    }
    if (url.hostname === "api.crossref.org" && url.searchParams.has("filter")) {
      return Response.json({ message: { items: [] } });
    }
    return new Response(null, { status: 404 });
  });
  const receipt = await runTool("verify_doi_and_citation", { doi: locator, title }, { fetchImpl });
  expect(receipt.result).toMatchObject({
    verdict: "verified", match: "doi", canonical: { doi, title }, field_status: { title: "match" },
  });
  if (receipt.tool !== "verify_doi_and_citation") throw new Error("Wrong receipt tool");
  if (!receipt.result.canonical) throw new Error("Missing canonical paper");
  expect(receipt.result.canonical.apa?.split(" ").at(-1)).toBe(locator);

  const api = new Upstream({ fetchImpl }, AbortSignal.timeout(5000), Date.now() + 5000);
  const indexed = await crossrefFind(api, doi);
  if (!indexed) throw new Error("Missing synthetic Crossref paper");
  const compatible: Paper = { source: "openalex", kind: "article", title, authors: [], publisher: "Weak peer" };
  const conflicting: Paper = { ...compatible, doi, title: "Café research in C#", publisher: undefined };
  expect(deduplicate([indexed, compatible])).toHaveLength(1);
  for (const papers of [[indexed, conflicting, compatible], [compatible, conflicting, indexed]]) {
    const groups = deduplicate(papers);
    expect(groups).toHaveLength(2);
    expect(groups.find(paper => !paper.doi)?.publisher).toBe("Weak peer");
    expect(groups.find(paper => paper.doi === doi)?.publisher).not.toBe("Weak peer");
  }
});
