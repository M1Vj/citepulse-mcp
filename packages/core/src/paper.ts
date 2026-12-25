import { doiIdentifier } from "./input.ts";
import type { Source } from "./upstream.ts";

export interface Person {
  name: string;
  given?: string;
  family?: string;
  organization?: boolean;
}

export type PaperKind = "article" | "inproceedings" | "book" | "incollection" | "techreport" | "dataset" | "preprint" | "misc";

export interface Paper {
  source: Source;
  title: string;
  authors: Person[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  openAlexId?: string;
  citations?: number;
  pdf?: string;
  kind: PaperKind;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  isRetracted?: boolean;
}

export const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

export function normalizeTitle(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[’']/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function titleSimilarity(left: string, right: string): number {
  const normalizedLeft = normalizeTitle(left);
  const normalizedRight = normalizeTitle(right);
  if (!normalizedLeft || !normalizedRight) return 0;
  if (normalizedLeft === normalizedRight) return 1;
  const leftWords = normalizedLeft.split(" ");
  const rightWords = normalizedRight.split(" ");
  const bigrams = (words: string[]) => words.slice(1).map((word, index) => `${words[index]} ${word}`);
  const tokenScore = dice(leftWords, rightWords);
  const orderScore = leftWords.length > 1 && rightWords.length > 1 ? dice(bigrams(leftWords), bigrams(rightWords)) : tokenScore;
  return Math.round(10000 * (0.85 * tokenScore + 0.15 * orderScore)) / 10000;
}

function dice(leftWords: string[], rightWords: string[]): number {
  const counts = new Map<string, number>();
  for (const word of leftWords) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of rightWords) {
    const available = counts.get(word) ?? 0;
    if (available > 0) {
      shared++;
      counts.set(word, available - 1);
    }
  }
  return 2 * shared / (leftWords.length + rightWords.length);
}

export function person(name: string): Person {
  const parts = name.split(/,\s*/, 2);
  if (parts.length === 2 && parts[0] && parts[1]) return { name, family: parts[0], given: parts[1] };
  const words = name.split(/\s+/);
  if (words.length === 1) return { name, family: name };
  const vancouver = /^(.*\p{Ll}\S*(?: \S+)*?) ((?:\p{Lu}\.?){1,3}(?: (?:\p{Lu}\.?){1,3})*)$/u.exec(name);
  if (vancouver) return { name, family: vancouver[1], given: vancouver[2]!.replace(/\p{Lu}(?=\p{Lu})/gu, "$& ") };
  if (/^(?:jr\.?|sr\.?|ii|iii|iv)$/i.test(words.at(-1) ?? "")) words.pop();
  let familyStart = words.length - 1;
  while (familyStart > 1 && /^(?:da|de|del|della|der|di|du|la|le|van|von)$/i.test(words[familyStart - 1]!)) familyStart--;
  return { name, given: words.slice(0, familyStart).join(" "), family: words.slice(familyStart).join(" ") };
}

function surname(author: Person): string {
  return normalizeTitle(author.organization ? author.name : author.family ?? person(author.name).family ?? author.name);
}

export function surnameOverlap(claimed: string[], indexed: Person[]): number {
  const claimedSurnames = [...new Set(claimed.map((name) => surname(person(name))).filter(Boolean))];
  const indexedSurnames = new Set(indexed.flatMap((author) => {
    const name = surname(author);
    return author.organization ? [name] : [name, name.split(" ").at(-1)!];
  }).filter(Boolean));
  if (!claimedSurnames.length) return 0;
  const organizationNames = new Set(indexed.filter((author) => author.organization).map(surname));
  const matched = claimedSurnames.filter((name) => indexedSurnames.has(name) || indexedSurnames.has(name.split(" ").at(-1)!));
  const matchingOrganizations = new Set(claimed.filter((name) => organizationNames.has(normalizeTitle(name))).map((name) => surname(person(name))));
  for (const name of matchingOrganizations) if (!matched.includes(name)) matched.push(name);
  return Math.round(10000 * matched.length / claimedSurnames.length) / 10000;
}

export function doiPath(doi: string): string {
  return doi.split("/").map(encodeURIComponent).join("/");
}

export function arxivIdentifier(value: string): string | undefined {
  const id = value.replace(/^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/|arxiv:)/i, "")
    .replace(/\.pdf$/i, "").replace(/v\d+$/i, "").toLowerCase();
  return /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})$/.test(id) ? id : undefined;
}

function arxivFromDoi(doi?: string): string | undefined {
  return doi?.startsWith("10.48550/arxiv.") ? arxivIdentifier(doi.slice("10.48550/arxiv.".length)) : undefined;
}

function arxivFor(paper: Paper): string | undefined {
  return paper.arxivId ?? arxivFromDoi(paper.doi);
}

const latex: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\textbraceleft{}", "}": "\\textbraceright{}", "%": "\\%", "&": "\\&", "#": "\\#",
  "$": "\\$", "_": "\\_", "^": "\\textasciicircum{}", "~": "\\textasciitilde{}",
};

function latexEscape(text: string): string {
  return text.replace(/[\\{}%&#$_^~]/g, (character) => latex[character]!);
}

function apaPerson(author: Person): string {
  if (author.organization || !author.given || !author.family) return author.family ?? author.name;
  const initials = author.given.split(/\s+/).map((part) => part.split("-")
    .map((name) => `${[...name.replace(/^[^\p{L}]*/u, "")][0] ?? ""}.`).join("-")).join(" ");
  return `${author.family}, ${initials}`;
}

function authorList(authors: Person[]): string {
  const names = authors.map(apaPerson);
  if (names.length > 20) return `${names.slice(0, 19).join(", ")}, … ${names.at(-1)}`;
  if (names.length === 2) return names.join(", & ");
  if (names.length > 2) return `${names.slice(0, -1).join(", ")}, & ${names.at(-1)}`;
  return names[0] ?? "";
}

function terminalPeriod(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

export function citationFormats(paper: Paper): { bibtex: string | null; apa: string | null } {
  if (!paper.title) return { bibtex: null, apa: null };
  const surnameKey = normalizeTitle(paper.authors[0] ? surname(paper.authors[0]) : "").replace(/[^a-z0-9]/g, "") || "work";
  const titleKey = normalizeTitle(paper.title).replace(/[^a-z0-9 ]/g, "").trim().split(" ")[0] || "citation";
  const key = `${surnameKey}${paper.year ?? "nd"}${titleKey}`;
  const arxivId = arxivFor(paper);
  const names = paper.authors.map((author) => {
    if (author.organization || !author.family) return `{${latexEscape(author.name)}}`;
    return latexEscape(author.given ? `${author.family}, ${author.given}` : author.family);
  });
  const venueField = paper.kind === "article" ? "journal" : ["inproceedings", "incollection"].includes(paper.kind) ? "booktitle" : "howpublished";
  const bibtexFields: [string, string | undefined][] = [
    ["title", `{${latexEscape(paper.title)}}`], ["author", names.length ? names.join(" and ") : undefined],
    ["year", paper.year?.toString()], [venueField, paper.venue && latexEscape(paper.venue)],
    ["volume", paper.volume && latexEscape(paper.volume)], ["number", paper.issue && latexEscape(paper.issue)],
    ["pages", paper.pages && latexEscape(paper.pages.replace(/[–—]|(?<=\d)-(?=\d)/g, "--"))],
    [paper.kind === "techreport" ? "institution" : "publisher", paper.publisher && latexEscape(paper.publisher)],
    ["doi", paper.doi && paper.doi.replace(/[{}]/g, (brace) => latex[brace]!)], ["eprint", arxivId], ["archivePrefix", arxivId ? "arXiv" : undefined],
  ];
  const bibtexType = ["preprint", "dataset"].includes(paper.kind) ? "misc" : paper.kind;
  const bibtex = `@${bibtexType}{${key},\n${bibtexFields.filter(([, value]) => value).map(([field, value]) => `  ${field} = {${value}}`).join(",\n")}\n}`;

  const authors = authorList(paper.authors);
  const workLabel = paper.kind === "dataset" ? " [Data set]" : paper.kind === "preprint" ? " [Preprint]" : "";
  const title = terminalPeriod(`${paper.title}${workLabel}`);
  const date = `(${paper.year ?? "n.d."}).`;
  const prefix = authors ? `${terminalPeriod(authors)} ${date} ${title}` : `${title} ${date}`;
  const volumeIssue = `${paper.volume ?? ""}${paper.issue ? `(${paper.issue})` : ""}`;
  const container = paper.kind === "article"
    ? [paper.venue, volumeIssue, paper.pages].filter(Boolean).join(", ")
    : paper.kind === "incollection" || paper.kind === "inproceedings"
      ? [paper.venue && `In ${paper.venue}${paper.pages ? ` (pp. ${paper.pages})` : ""}`, paper.publisher].filter(Boolean).join(". ")
      : paper.kind === "preprint" ? paper.venue ?? paper.publisher ?? "" : paper.publisher ?? paper.venue ?? "";
  const locator = paper.doi ? `https://doi.org/${doiPath(paper.doi).replace(/\.+$/, (dots) => "%2E".repeat(dots.length))}` : arxivId ? `https://arxiv.org/abs/${arxivId}` : "";
  return { bibtex, apa: [prefix, container && terminalPeriod(container), locator].filter(Boolean).join(" ") };
}

export function publicPaper(paper: Paper) {
  return {
    title: paper.title,
    authors: paper.authors.map((author) => author.name),
    year: paper.year ?? null,
    venue: paper.venue ?? null,
    doi: paper.doi ?? null,
    arxiv_id: arxivFor(paper) ?? null,
    openalex_id: paper.openAlexId ?? null,
    citation_count: paper.citations ?? null,
    open_access_pdf_url: paper.pdf ?? null,
    ...citationFormats(paper),
  };
}

function hasSameIdentifier(left: Paper, right: Paper): boolean {
  return Boolean((left.doi && left.doi === right.doi) || (arxivFor(left) && arxivFor(left) === arxivFor(right)) ||
    (left.openAlexId && left.openAlexId === right.openAlexId));
}

function samePaper(left: Paper, right: Paper): boolean {
  if (hasSameIdentifier(left, right)) return true;
  if ((left.doi && right.doi) || (arxivFor(left) && arxivFor(right)) || (left.openAlexId && right.openAlexId)) return false;
  const title = normalizeTitle(left.title);
  if (!title || title !== normalizeTitle(right.title)) return false;
  const leftFirst = left.authors[0];
  const rightFirst = right.authors[0];
  return (!leftFirst || !rightFirst || surname(leftFirst) === surname(rightFirst)) &&
    (left.year === undefined || right.year === undefined || Math.abs(left.year - right.year) <= 1);
}

export function mergePapers(first: Paper, fallback: Paper): Paper {
  const arxivId = arxivFor(first) ?? arxivFor(fallback);
  const doi = first.doi && arxivFromDoi(first.doi) && fallback.doi && !arxivFromDoi(fallback.doi)
    ? fallback.doi : first.doi ?? fallback.doi;
  const preferredCitations = first.source === "openalex" ? first.citations : fallback.source === "openalex" ? fallback.citations : undefined;
  return {
    ...first,
    title: first.title || fallback.title,
    authors: first.authors.length ? first.authors : fallback.authors,
    year: first.year ?? fallback.year,
    venue: first.venue ?? fallback.venue,
    doi,
    arxivId,
    openAlexId: first.openAlexId ?? fallback.openAlexId,
    citations: preferredCitations ?? first.citations ?? fallback.citations,
    pdf: first.pdf ?? fallback.pdf,
    kind: first.kind === "misc" ? fallback.kind : first.kind,
    volume: first.volume ?? fallback.volume,
    issue: first.issue ?? fallback.issue,
    pages: first.pages ?? fallback.pages,
    publisher: first.publisher ?? fallback.publisher,
    isRetracted: first.isRetracted === true || fallback.isRetracted === true ? true : first.isRetracted ?? fallback.isRetracted,
  };
}

export function deduplicate(papers: Paper[]): Paper[] {
  const groups: { members: Paper[]; canonical: Paper }[] = [];
  for (const paper of papers) {
    const sharedIds = groups.map((group, index) => group.members.some((member) => hasSameIdentifier(member, paper)) ? index : -1)
      .filter((index) => index >= 0);
    const sharedTitles = sharedIds.length ? [] : groups.map((group, index) => samePaper(group.canonical, paper) ? index : -1)
      .filter((index) => index >= 0);
    const index = sharedIds[0] ?? (sharedTitles.length === 1 ? sharedTitles[0] : undefined);
    if (index === undefined) {
      groups.push({ members: [paper], canonical: paper });
      continue;
    }
    const group = groups[index]!;
    group.members.push(paper);
    group.canonical = mergePapers(group.canonical, paper);
    for (const duplicate of sharedIds.slice(1).reverse()) {
      const other = groups[duplicate]!;
      group.members.push(...other.members);
      group.canonical = mergePapers(group.canonical, other.canonical);
      groups.splice(duplicate, 1);
    }
  }
  return groups.map((group) => group.canonical);
}

export function asDoi(value: string | undefined): string | undefined {
  return value ? doiIdentifier(value, "registry") ?? undefined : undefined;
}
