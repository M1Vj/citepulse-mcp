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

const foldTitle = (text: string) => text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "");
const words = (folded: string) => folded.replace(/[’']/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function normalizeTitle(text: string): string {
  return words(foldTitle(text));
}

// A switch from a non-Latin script is a boundary even without whitespace.
// Keep Latin suffixes like "music++" and identifier digits outside the guard.
const languageToken = /(?<![\p{Script=Latin}\p{N}])(?:c\+\+|[cf]#|(?:[cf]|\.?net)(?!\p{Script=Latin}))/gu;
const languageFamily = (token: string) => token.replace(/[.+#]/g, "");
function titleEvidence(text: string) {
  const tokens: string[] = [];
  const spaced = foldTitle(text).replace(languageToken, token => {
    tokens.push(token);
    return token === languageFamily(token) ? token : " " + token + " ";
  });
  return { tokens, normalized: words(spaced) };
}

function compatibleTitleLanguageSymbols(l: string[], r: string[]): boolean {
  const relevantFamilies = new Set([...l, ...r]
    .filter((token) => token !== languageFamily(token))
    .map(languageFamily));
  if (!relevantFamilies.size) return true;
  const significant = (tokens: string[]) => tokens.filter((token) => relevantFamilies.has(languageFamily(token)));
  const ls = significant(l);
  const rs = significant(r);
  return ls.length === rs.length && ls.every((token, index) => token === rs[index]);
}

export function titleSimilarity(left: string, right: string): number {
  const a = titleEvidence(left), b = titleEvidence(right);
  return compatibleTitleLanguageSymbols(a.tokens, b.tokens) ? wordSimilarity(a.normalized, b.normalized) : 0;
}

export function normalizedTextSimilarity(left: string, right: string): number {
  return wordSimilarity(normalizeTitle(left), normalizeTitle(right));
}

function wordSimilarity(normalizedLeft: string, normalizedRight: string): number {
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

export function surnameEvidence(claimed: string[], indexed: Person[]): { overlap: number; usedAbbreviation: boolean } {
  const organizationNames = new Set(indexed.filter((author) => author.organization).map(surname).filter(Boolean));
  const indexedFamilies = new Set(indexed.filter((author) => !author.organization).map(surname).filter(Boolean));
  const claimedOrganizations = new Set<string>();
  const claimedFamilies = new Set<string>();
  for (const name of claimed) {
    const normalized = normalizeTitle(name);
    if (organizationNames.has(normalized)) claimedOrganizations.add(normalized);
    else if (!name.includes(",") && indexedFamilies.has(normalized)) claimedFamilies.add(normalized);
    else {
      const family = surname(person(name));
      if (family) claimedFamilies.add(family);
    }
  }
  const total = claimedOrganizations.size + claimedFamilies.size;
  if (!total) return { overlap: 0, usedAbbreviation: false };

  const used = new Set<string>();
  for (const family of claimedFamilies) {
    if (indexedFamilies.has(family)) used.add(family);
  }
  let matched = claimedOrganizations.size + used.size;
  let usedAbbreviation = false;
  for (const family of claimedFamilies) {
    if (family.includes(" ") || indexedFamilies.has(family)) continue;
    // A short claimed surname may abbreviate one distinct, otherwise-unused indexed family.
    const candidates = [...indexedFamilies].filter((name) => name.endsWith(" " + family));
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    if (candidate && !used.has(candidate)) {
      used.add(candidate);
      matched++;
      usedAbbreviation = true;
    }
  }
  return { overlap: Math.round(10000 * matched / total) / 10000, usedAbbreviation };
}

export function surnameOverlap(claimed: string[], indexed: Person[]): number {
  return surnameEvidence(claimed, indexed).overlap;
}

export function doiPath(doi: string): string {
  return doi.split("/").map(encodeURIComponent).join("/");
}

export function arxivIdentifier(value: string): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || /[\p{C}\\]/u.test(value)) return undefined;
  const raw = value.trim();
  const path = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^?#]+)(?:[?#].*)?$/i.exec(raw);
  const id = (path?.[1] ?? raw.replace(/^arxiv: */i, "")).replace(/\.pdf$/i, "").replace(/v[1-9]\d*$/i, "").toLowerCase();
  return /^(?:\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}|[a-z]+(?:[.-][a-z]+)*\/\d{2}(?:0[1-9]|1[0-2])\d{3})$/.test(id) ? id : undefined;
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
  const a = titleEvidence(left.title), b = titleEvidence(right.title);
  if (!a.normalized || a.normalized !== b.normalized || !compatibleTitleLanguageSymbols(a.tokens, b.tokens)) return false;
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

// Collect shared-identifier evidence up front without choosing a canonical record.
function identifierPeers(papers: Paper[]): Map<Paper, Paper[]> {
  const components: Paper[][] = [];
  for (const paper of papers) {
    const matches = components.flatMap((members, index) =>
      members.some((member) => hasSameIdentifier(member, paper)) ? [index] : []);
    const first = matches[0];
    if (first === undefined) {
      components.push([paper]);
      continue;
    }
    const component = components[first]!;
    component.push(paper);
    for (const index of matches.slice(1).reverse()) {
      component.push(...components[index]!);
      components.splice(index, 1);
    }
  }
  return new Map(components.flatMap((component) =>
    component.map((member) => [member, component] as const)));
}

function compatibleFallbackLanguage(members: Paper[], paper: Paper, peers: Map<Paper, Paper[]>): boolean {
  const left = new Set(members.flatMap((member) => peers.get(member) ?? [member]));
  const right = peers.get(paper) ?? [paper];
  return [...left].every((a) => right.every((b) =>
    !a.title.trim() || !b.title.trim() || compatibleTitleLanguageSymbols(titleEvidence(a.title).tokens, titleEvidence(b.title).tokens)));
}

export function deduplicate(papers: Paper[]): Paper[] {
  const peers = identifierPeers(papers);
  const groups: { members: Paper[]; canonical: Paper }[] = [];
  for (const paper of papers) {
    const sharedIds = groups.map((group, index) => group.members.some((member) => hasSameIdentifier(member, paper)) ? index : -1)
      .filter((index) => index >= 0);
    const sharedTitles = sharedIds.length ? [] : groups.map((group, index) => samePaper(group.canonical, paper) && compatibleFallbackLanguage(group.members, paper, peers) ? index : -1)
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
