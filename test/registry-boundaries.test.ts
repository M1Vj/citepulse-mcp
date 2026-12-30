import { expect, test } from "bun:test";
import { arxivIdentifier, doiIdentifier, pmidIdentifier, urlIdentifier } from "../packages/core/src/index.ts";
import { claimInput, graphInput, referencesInput, searchInput } from "../packages/core/src/input.ts";
import { crossrefRetraction, openAlexFind } from "../packages/core/src/sources.ts";
import { retryDelay, Upstream } from "../packages/core/src/upstream.ts";

test("identifiers preserve escaped DOI punctuation and reject disguised authorities", () => {
  expect(doiIdentifier("https://doi.org/10.1234%2FAb%2E.")).toBe("10.1234/ab.");
  for (const tail of ["%2E%2E/x", "a%E2%80%8Bb", "abc%00", "%GG"]) {
    expect(doiIdentifier("https://doi.org/10.1234/" + tail)).toBeNull();
  }
  expect(arxivIdentifier("https://arxiv.org/pdf/2401.01234v2.pdf?download=1")).toBe("2401.01234");
  expect(arxivIdentifier("arXiv: hep-th/9901001v2")).toBe("hep-th/9901001");
  for (const bad of ["https://evilarxiv.org/abs/2401.01234", "2413.12345", "2401.12345v0", "2401.12345?x"]) {
    expect(arxivIdentifier(bad)).toBeUndefined();
  }
  for (const id of ["PMID: 12345", "https://pubmed.ncbi.nlm.nih.gov/12345/", "12345"]) expect(pmidIdentifier(id)).toBe("12345");
  for (const bad of ["0", "-1", "1234567890", "https://pubmed.ncbi.nlm.nih.gov.example/12345"]) expect(pmidIdentifier(bad)).toBeNull();
  expect(urlIdentifier("HTTPS://Example.org:443/p?q=1")).toBe("https://example.org/p?q=1");
  for (const bad of ["https://u@a.test", "http://a.test#x", "https://a.test\\path", "https://bad\nhost", "file:///x"]) expect(urlIdentifier(bad)).toBeNull();
});

test("retry delay rejects excess waits without overflowing or parsing numeric garbage as a date", () => {
  const date = "Wed, 21 Oct 2015 07:28:00 GMT";
  expect(retryDelay(date, Date.parse(date) - 3500)).toBe(3500);
  expect(retryDelay(date, Date.parse(date) - 3501)).toBeNull();
  expect(retryDelay(date, Date.parse(date) + 1)).toBe(0);
  for (const value of ["4", "9".repeat(350)]) expect(retryDelay(value)).toBeNull();
  for (const value of [null, "1.5", "-1", "garbage"]) expect(retryDelay(value)).toBe(350);
});

test("a long Retry-After advances shared pacing beyond the local retry sleep budget", async () => {
  const attempts: number[] = [];
  let first = true;
  const fetchImpl = async () => {
    attempts.push(Date.now());
    if (first) {
      first = false;
      return new Response(null, { status: 429, headers: { "Retry-After": "4" } });
    }
    return Response.json({ ok: true });
  };
  const firstRequest = new Upstream({ fetchImpl }, AbortSignal.timeout(1000), Date.now() + 1000).json("arxiv", "/first");
  await expect(firstRequest).rejects.toThrow();
  const second = new Upstream({ fetchImpl }, AbortSignal.timeout(6000), Date.now() + 6000).json("arxiv", "/second");
  await expect(second).resolves.toEqual({ ok: true });
  expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(3990);
}, 8000);

const fixture = (body: unknown) => new Upstream({ fetchImpl: async () => Response.json(body) }, new AbortController().signal, Date.now() + 5000);
test("malformed or incomplete evidence cannot become a clean retraction check or graph", async () => {
  const doi = "10.1234/a";
  await expect(crossrefRetraction(fixture({ message: { items: [null] } }), doi)).rejects.toThrow();
  expect(await crossrefRetraction(fixture({ message: { items: [null, { "update-to": [{ type: "retraction", DOI: doi }] }] } }), doi)).toBe(true);
  const year = { year: 2020, cited_by_count: 1 };
  for (const counts of [{}, [year, year], [null], [{ ...year, cited_by_count: -1 }]]) {
    await expect(openAlexFind(fixture({ id: "W1", counts_by_year: counts }), "W1", true)).rejects.toThrow();
  }
});

test("reject invalid schema combinations before transport", () => {
  expect(() => claimInput({ title: "a", authors: [null] })).toThrow();
  expect(() => referencesInput(["10.1234/a", { title: "x", extra: 1 }])).toThrow("references[1]");
  expect(() => graphInput({ doi: "10.1234/a", openalex_id: "W1" })).toThrow();
  expect(() => searchInput({ query: "x", limit: 1.5 })).toThrow();
});
