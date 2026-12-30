import { decodeHTMLStrict } from "entities";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { OperationalFetchError } from "./errors.ts";
import { isObject, openAlexIdentifier, urlIdentifier, type ObjectValue } from "./input.ts";
import { arxivIdentifier, asDoi, doiPath, person, type Paper, type PaperKind, type Person } from "./paper.ts";
import type { Source, Upstream } from "./upstream.ts";

function record(value: unknown): ObjectValue {
  return isObject(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function atomList(value: unknown): unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\p{Cc}\p{Cs}\s]+/gu, " ").trim().slice(0, 2000).trim() || undefined;
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function year(value: unknown): number | undefined {
  const number = numeric(value);
  return number && number <= 9999 ? number : undefined;
}

function dateYear(value: unknown): number | undefined {
  return year(list(list(record(value)["date-parts"])[0])[0]);
}

function markup(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return clean(value.replace(/<\/?[a-z][\w:.-]*(?:\s[^<>]*)?\s*\/?>/gi, "")
    .replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z0-9]*);/gi, (match, token: string) => {
      // Decode only this original, semicolon-terminated named reference.
      if (token[0] !== "#") return decodeHTMLStrict(match);
      const hexadecimal = token[1]?.toLowerCase() === "x";
      const point = Number.parseInt(token.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }));
}

function pdfUrl(value: unknown): string | undefined {
  const normalized = urlIdentifier(value);
  if (!normalized || normalized.length > 2000) return undefined;
  const url = new URL(normalized);
  if (url.protocol === "http:" && url.hostname === "arxiv.org" && !url.port) url.protocol = "https:";
  return url.protocol === "https:" ? url.href : undefined;
}

function kind(value: unknown): PaperKind {
  switch (typeof value === "string" ? value.toLowerCase() : "") {
    case "journalarticle":
    case "journal-article":
    case "article": return "article";
    case "conferencepaper":
    case "proceedings-article": return "inproceedings";
    case "book":
    case "monograph": return "book";
    case "bookchapter":
    case "book-chapter": return "incollection";
    case "report": return "techreport";
    case "dataset": return "dataset";
    case "preprint":
    case "posted-content": return "preprint";
    default: return "misc";
  }
}

function people(values: unknown[], convert: (value: ObjectValue) => Person | undefined): Person[] {
  return values.slice(0, 1000).flatMap((entry) => {
    const author = convert(record(entry));
    return author ? [author] : [];
  });
}

function nameFromFields(given: string | undefined, family: string | undefined, name: string | undefined, organization = false): Person | undefined {
  if (organization && name) return { name, organization: true };
  if (family) return { name: [given, family].filter(Boolean).join(" "), given, family };
  return name ? person(name) : given ? { name: given } : undefined;
}

const RETRACTION_KIND = /^(?:withdrawal|withdrawn|removal|removed|retraction|retracted)$/i;
function isRetractionKind(value: unknown): boolean {
  return typeof value === "string" && RETRACTION_KIND.test(value.trim());
}

function crossrefPaper(item: ObjectValue): Paper {
  const title = markup(list(item.title)[0]);
  const subtitle = markup(list(item.subtitle)[0]);
  const updates = [...list(item["updated-by"]), ...list(item["update-to"])];
  const retracted = item["is-retracted"] === true || updates.some((notice) => isRetractionKind(record(notice).type));
  return {
    source: "crossref",
    title: [title, subtitle === title ? undefined : subtitle].filter(Boolean).join(title?.endsWith(":") ? " " : ": "),
    authors: people(list(item.author), (author) => nameFromFields(clean(author.given), clean(author.family), clean(author.name), Boolean(author.name && !author.family))),
    year: dateYear(item.issued) ?? dateYear(item.published) ?? dateYear(item["published-print"]) ?? dateYear(item["published-online"]),
    venue: markup(list(item["container-title"])[0]) ?? markup(item.institution && record(list(item.institution)[0]).name),
    doi: asDoi(clean(item.DOI)),
    citations: numeric(item["is-referenced-by-count"]),
    kind: kind(item.type),
    volume: clean(item.volume), issue: clean(item.issue), pages: clean(item.page) ?? clean(item["article-number"]),
    publisher: markup(item.publisher),
    isRetracted: retracted ? true : undefined,
  };
}

function openAlexPaper(item: ObjectValue): Paper {
  const primary = record(item.primary_location);
  const best = record(item.best_oa_location);
  const bibliographic = record(item.biblio);
  const firstPage = clean(bibliographic.first_page);
  const lastPage = clean(bibliographic.last_page);
  const openLocations = [best, primary, ...list(item.locations).slice(0, 1000).map(record)];
  const title = markup(item.title) ?? markup(item.display_name) ?? "";
  const retracted = item.is_retracted === true || isRetractionKind(item.type) ||
    /^(?:withdrawal|withdrawn|removal|removed|retraction|retracted)(?:\s+notice)?\s*[:–—]/i.test(title);
  return {
    source: "openalex",
    title,
    authors: people(list(item.authorships), (authorship) => {
      const name = clean(record(authorship.author).display_name) ?? clean(authorship.raw_author_name);
      return name ? person(name) : undefined;
    }),
    year: year(item.publication_year),
    venue: markup(record(primary.source).display_name),
    doi: asDoi(clean(item.doi)),
    arxivId: arxivIdentifier(clean(record(item.ids).arxiv) ?? "") ?? arxivIdentifier(clean(best.landing_page_url) ?? ""),
    openAlexId: openAlexIdentifier(clean(item.id) ?? "") ?? undefined,
    citations: numeric(item.cited_by_count),
    pdf: openLocations.flatMap((location) => location.is_oa === true || location === best ? [pdfUrl(location.pdf_url)] : []).find(Boolean),
    kind: kind(item.type),
    volume: clean(bibliographic.volume), issue: clean(bibliographic.issue),
    pages: firstPage && lastPage && firstPage !== lastPage ? `${firstPage}–${lastPage}` : firstPage,
    isRetracted: retracted ? true : item.is_retracted === false ? false : undefined,
  };
}

function dataCitePaper(item: ObjectValue): Paper {
  const attributes = record(item.attributes);
  const container = record(attributes.container);
  const publisher = clean(attributes.publisher) ?? clean(record(attributes.publisher).name);
  return {
    source: "datacite",
    title: markup(record(list(attributes.titles).find((title) => !record(title).titleType) ?? list(attributes.titles)[0]).title) ?? "",
    authors: people(list(attributes.creators), (author) => nameFromFields(clean(author.givenName), clean(author.familyName), clean(author.name), author.nameType === "Organizational")),
    year: year(attributes.publicationYear),
    venue: markup(container.title),
    doi: asDoi(clean(attributes.doi) ?? clean(item.id)),
    citations: numeric(attributes.citationCount),
    kind: kind(record(attributes.types).resourceTypeGeneral),
    volume: clean(container.volume), issue: clean(container.issue),
    publisher,
  };
}

function arxivPaper(entry: ObjectValue): Paper {
  const id = arxivIdentifier(clean(entry.id) ?? "");
  const date = clean(entry.published);
  const links = atomList(entry.link).map(record);
  return {
    source: "arxiv",
    title: clean(entry.title) ?? "",
    authors: people(atomList(entry.author), (author) => {
      const name = clean(author.name);
      return name ? person(name) : undefined;
    }),
    year: date && /^\d{4}-/.test(date) ? year(Number(date.slice(0, 4))) : undefined,
    doi: asDoi(clean(entry.doi)),
    venue: "arXiv",
    arxivId: id,
    pdf: pdfUrl(links.find((link) => link["@_type"] === "application/pdf" || link["@_title"] === "pdf")?.["@_href"]),
    kind: "preprint",
  };
}

function shape(source: Source): never {
  throw new OperationalFetchError(source, "unexpected response structure.");
}

function searchRecords(source: Source, values: unknown, convert: (item: ObjectValue) => Paper, limit: number): Paper[] {
  if (!Array.isArray(values)) return shape(source);
  return values.slice(0, limit).map((item) => {
    if (!isObject(item)) return shape(source);
    const paper = convert(item);
    if (source === "openalex" ? !paper.openAlexId : !paper.doi) return shape(source);
    return paper;
  }).filter((paper) => paper.title);
}

const OPEN_ALEX_FIELDS = "id,doi,title,display_name,publication_year,type,authorships,primary_location,best_oa_location,open_access,ids,is_retracted,cited_by_count,biblio";

export async function crossrefFind(api: Upstream, doi: string): Promise<Paper | null> {
  const response = await api.json("crossref", `/works/${doiPath(doi)}`, {}, true);
  if (response === undefined) return null;
  const paper = crossrefPaper(record(record(response).message));
  if (paper.doi !== doi) return shape("crossref");
  return paper;
}

export async function crossrefSearch(api: Upstream, query: string, limit: number, bibliographic = false): Promise<Paper[]> {
  const response = await api.json("crossref", "/works", {
    [bibliographic ? "query.bibliographic" : "query"]: query,
    rows: String(limit),
    select: "DOI,title,subtitle,author,issued,published,container-title,type,publisher,volume,issue,page,article-number,is-referenced-by-count,update-to",
  });
  return searchRecords("crossref", record(record(response).message).items, crossrefPaper, limit);
}

export async function crossrefRetraction(api: Upstream, doi: string): Promise<boolean | null> {
  // A comma or colon inside a DOI would enter Crossref's filter syntax.
  if (/[,|:]/.test(doi)) return null;
  const response = await api.json("crossref", "/works", { filter: `updates:${doi}`, rows: "100", select: "DOI,update-to" });
  const items = record(record(response).message).items;
  if (!Array.isArray(items)) return shape("crossref");
  // Unreadable notices cannot establish the absence of a retraction.
  let incomplete = false;
  for (const notice of items) {
    const updates = record(notice)["update-to"];
    if (!Array.isArray(updates) || !updates.length) {
      incomplete = true;
      continue;
    }
    for (const update of updates) {
      const { DOI, type } = record(update);
      const target = asDoi(clean(DOI));
      if (isRetractionKind(type) && target === doi) return true;
      if (!target || !clean(type)) incomplete = true;
    }
  }
  const total = record(record(response).message)["total-results"];
  if (incomplete || (total !== undefined && numeric(total) !== items.length)) return shape("crossref");
  return false;
}

export async function dataCiteFind(api: Upstream, doi: string): Promise<Paper | null> {
  const response = await api.json("datacite", `/dois/${doiPath(doi)}`, {}, true);
  if (response === undefined) return null;
  const paper = dataCitePaper(record(record(response).data));
  if (paper.doi !== doi) return shape("datacite");
  return paper;
}

export async function dataCiteSearch(api: Upstream, title: string, limit: number): Promise<Paper[]> {
  const query = `titles.title:"${title.replace(/[\\"]/g, "\\$&")}"`;
  const response = await api.json("datacite", "/dois", { query, "page[size]": String(limit) });
  return searchRecords("datacite", record(response).data, dataCitePaper, limit);
}

export interface CitationYear { year: number; cited_by_count: number }

export async function openAlexFind(api: Upstream, identifier: string, graph = false) {
  const doi = identifier.startsWith("10.") ? identifier : null;
  const path = doi ? `/works/doi:${doiPath(doi)}` : `/works/${identifier}`;
  const response = await api.json("openalex", path, { select: graph ? `${OPEN_ALEX_FIELDS},counts_by_year,referenced_works_count` : OPEN_ALEX_FIELDS }, true);
  if (response === undefined) return null;
  const item = record(response);
  const paper = openAlexPaper(item);
  if (!paper.openAlexId || (doi ? paper.doi !== doi : paper.openAlexId !== identifier)) return shape("openalex");
  if (graph && item.counts_by_year != null && !Array.isArray(item.counts_by_year)) return shape("openalex");
  const seen = new Set<number>();
  const countsByYear: CitationYear[] = list(item.counts_by_year).flatMap((item) => {
    const citationYear = year(record(item).year);
    const count = numeric(record(item).cited_by_count);
    if (citationYear === undefined || count === undefined || seen.has(citationYear)) return shape("openalex");
    seen.add(citationYear);
    return [{ year: citationYear, cited_by_count: count }];
  });
  return { paper, countsByYear, referencedCount: numeric(item.referenced_works_count) };
}

export async function openAlexList(api: Upstream, params: Record<string, string>, limit: number): Promise<Paper[]> {
  const response = await api.json("openalex", "/works", {
    ...params, per_page: String(limit), select: OPEN_ALEX_FIELDS, include_pulled: "true",
  });
  return searchRecords("openalex", record(response).results, openAlexPaper, limit);
}

export async function openAlexDoiBatch(api: Upstream, dois: string[]): Promise<Map<string, Paper>> {
  const papers = await openAlexList(api, { filter: `doi:${dois.join("|")}` }, 100);
  const requested = new Set(dois);
  return new Map(papers.flatMap((paper) => paper.doi && requested.has(paper.doi) ? [[paper.doi, paper]] : []));
}

const atomParser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false });

export async function arxivSearch(api: Upstream, query: string, limit: number): Promise<Paper[]> {
  // Search text is a literal phrase spanning the fields exposed by the Atom API.
  const phrase = query.replace(/[\\"]/g, " ").replace(/\s+/g, " ").trim();
  const body = await api.text("arxiv", "/api/query", {
    search_query: `all:"${phrase}"`, start: "0", max_results: String(limit), sortBy: "relevance",
  });
  if (!body || /<!\s*(?:DOCTYPE|ENTITY)/i.test(body) || XMLValidator.validate(body) !== true) return shape("arxiv");
  try {
    const { feed } = record(atomParser.parse(body));
    if (!isObject(feed) || (feed.entry === undefined && clean(feed.totalResults) !== "0")) return shape("arxiv");
    return atomList(feed.entry).slice(0, limit).map((entry) => {
      const paper = arxivPaper(record(entry));
      if (!paper.arxivId || !paper.title) return shape("arxiv");
      return paper;
    });
  } catch {
    return shape("arxiv");
  }
}
