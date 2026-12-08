import type { FetchLike } from "../packages/core/src/index.ts";

export const DOI = "10.1234/fixture";
export const TITLE = "Café citations & reproducible science";
export const WORK_ID = "W123456";

export const crossref = {
  DOI, title: ["Café citations &amp; reproducible science"], author: [{ given: "Ana-Maria", family: "García" }, { given: "Kai", family: "Tan" }],
  issued: { "date-parts": [[2022, 5, 1]] }, "container-title": ["Journal of Citations"],
  publisher: "Example Press", type: "journal-article", volume: "3", issue: "2", page: "100-108",
  "is-referenced-by-count": 16,
};

export const openalex = {
  id: `https://openalex.org/${WORK_ID}`, doi: `https://doi.org/${DOI}`, title: TITLE,
  authorships: [{ author: { display_name: "Ana-Maria García" } }, { author: { display_name: "Kai Tan" } }],
  publication_year: 2022, type: "article", is_retracted: false, cited_by_count: 18,
  primary_location: { source: { display_name: "Journal of Citations" } },
  best_oa_location: { pdf_url: "https://papers.example/fixture.pdf", is_oa: true },
  referenced_works_count: 2, counts_by_year: [{ year: 2024, cited_by_count: 4 }, { year: 2025, cited_by_count: 6 }],
};

export const datacite = {
  id: DOI,
  attributes: {
    doi: DOI, titles: [{ title: TITLE }], creators: [{ givenName: "Ana-Maria", familyName: "García" }, { name: "Tan, Kai" }],
    publicationYear: 2022, publisher: "Example Archive", types: { resourceTypeGeneral: "Dataset" },
  },
};

export function arxivFeed(entries = "") {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns:openSearch="http://a9.com/-/spec/opensearch/1.1/">
    <openSearch:totalResults>${entries ? 1 : 0}</openSearch:totalResults>${entries}</feed>`;
}

export const arxivEntry = `<entry>
  <id>http://arxiv.org/abs/2210.01234v3</id><title>Café citations &amp; reproducible science</title>
  <published>2022-10-01T08:01:02Z</published><author><name>Ana-Maria García</name></author>
  <arxiv:doi>${DOI}</arxiv:doi><link title="pdf" href="http://arxiv.org/pdf/2210.01234v3" type="application/pdf"/>
</entry>`;

type Override = (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>;
export function fixtures(override?: Override, calls: URL[] = []): FetchLike {
  return async (url, init) => {
    calls.push(new URL(url));
    const changed = await override?.(url, init);
    if (changed) return changed;
    switch (url.hostname) {
      case "api.crossref.org":
        if (url.pathname === `/works/${DOI}`) return Response.json({ message: crossref });
        if (url.pathname === "/works") return Response.json({ message: { items: url.searchParams.has("filter") ? [] : [crossref] } });
        break;
      case "api.openalex.org":
        if (url.pathname === `/works/doi:${DOI}` || url.pathname === `/works/${WORK_ID}`) return Response.json(openalex);
        if (url.pathname === "/works") {
          const filter = url.searchParams.get("filter");
          return Response.json({ results: !filter || (filter.startsWith("doi:") && filter.slice(4).split("|").includes(DOI)) ? [openalex] : [] });
        }
        break;
      case "api.datacite.org":
        if (url.pathname === `/dois/${DOI}`) return Response.json({ data: datacite });
        if (url.pathname === "/dois") return Response.json({ data: [datacite] });
        break;
      case "export.arxiv.org":
        if (url.pathname === "/api/query") return new Response(arxivFeed(arxivEntry));
        break;
      default: throw new Error(`Unexpected fixture host: ${url.hostname}`);
    }
    return new Response(null, { status: 404 });
  };
}
