import { InvalidInputError, OperationalFetchError } from "./errors.ts";
import { claimInput, claimSchema, graphInput, graphSchema, referencesInput, referencesSchema, searchInput, searchSchema, type Claim } from "./input.ts";
import { compareText, deduplicate, mergePapers, normalizedTextSimilarity, publicPaper, surnameEvidence, surnameOverlap, titleSimilarity, type Paper } from "./paper.ts";
import {
  arxivSearch, crossrefFind, crossrefRetraction, crossrefSearch, dataCiteFind, dataCiteSearch, openAlexDoiBatch, openAlexFind, openAlexList,
  type CitationYear,
} from "./sources.ts";
import { makeReceipt } from "./receipt.ts";
import { Upstream, type UpstreamOptions } from "./upstream.ts";

const REGISTRIES = ["crossref", "openalex", "datacite"] as const;
const SEARCH_SOURCES = ["openalex", "arxiv", "crossref"] as const;
const VERIFY_LIMITATIONS = ["full_text_or_claim_grounding", "retractions_outside_openalex_and_crossref"];
const TITLE_THRESHOLD = 0.86;
const TOOL_DEADLINE_MS = 30000;

const definitions = {
  verify_doi_and_citation: {
    description: "Verify a DOI or citation against Crossref, OpenAlex and DataCite. Return field checks, retraction evidence, BibTeX and APA.",
    inputSchema: claimSchema,
  },
  search_papers_structured: {
    description: "Search OpenAlex, arXiv and Crossref and return up to 25 deduplicated bibliographic records.",
    inputSchema: searchSchema,
  },
  citation_graph_expand: {
    description: "Expand incoming and outgoing OpenAlex citation links and report annual citation velocity for a DOI or OpenAlex work ID.",
    inputSchema: graphSchema,
  },
  check_reference_list: {
    description: "Audit up to 25 references for metadata mismatches, missing matches and retractions in one receipt.",
    inputSchema: referencesSchema,
  },
};

export type ToolName = keyof typeof definitions;
export const TOOL_NAMES = Object.keys(definitions) as ToolName[];
export const TOOL_DEFINITIONS = TOOL_NAMES.map((name) => ({ name, ...definitions[name], annotations: { readOnlyHint: true, openWorldHint: true } }));
export function isToolName(name: unknown): name is ToolName {
  return typeof name === "string" && Object.hasOwn(definitions, name);
}

interface Metrics {
  title_similarity: number | null;
  author_surname_overlap: number | null;
  year_delta: number | null;
  venue_similarity: number | null;
}

function metrics(claim: Claim, paper?: Paper): Metrics {
  return {
    title_similarity: claim.title && paper?.title ? titleSimilarity(claim.title, paper.title) : null,
    author_surname_overlap: claim.authors && paper?.authors.length ? surnameOverlap(claim.authors, paper.authors) : null,
    year_delta: claim.year !== undefined && paper?.year !== undefined ? paper.year - claim.year : null,
    venue_similarity: claim.venue && paper?.venue ? normalizedTextSimilarity(claim.venue, paper.venue) : null,
  };
}

function candidate(claim: Claim, papers: Paper[]) {
  const scores = deduplicate(papers).map((paper) => {
    const checks = metrics(claim, paper);
    const score = (checks.title_similarity ?? 0) + (checks.author_surname_overlap ?? 0) * 0.18 +
      (checks.year_delta === 0 ? 0.06 : 0) + (checks.venue_similarity ?? 0) * 0.05;
    return { paper, checks, score };
  }).filter(({ checks }) => (checks.title_similarity ?? 0) >= TITLE_THRESHOLD)
    .sort((left, right) => right.score - left.score);
  const top = scores[0];
  const next = scores[1];
  if (!top) return { paper: undefined, match: "no_close_title" as const };
  if (next && top.score - next.score < 0.04) return { paper: undefined, match: "ambiguous_title" as const };
  return { paper: top.paper, match: "title" as const };
}

type Match = "doi" | "title" | "doi_not_found" | "no_close_title" | "ambiguous_title";
type Verdict = "verified" | "mismatch" | "not_found" | "retracted" | "ambiguous" | "unavailable";
type FieldStatus = "match" | "mismatch" | "unavailable" | "not_claimed";

function status(claimed: unknown, metric: number | null, predicate: (value: number) => boolean): FieldStatus {
  if (claimed === undefined) return "not_claimed";
  if (metric === null) return "unavailable";
  return predicate(metric) ? "match" : "mismatch";
}

type Observation<T> = { value?: T; error?: OperationalFetchError };
type RegistryRecords = [Observation<Paper[]>, Observation<Paper[]>, Observation<Paper[]>];

async function observe<T>(work: Promise<T>): Promise<Observation<T>> {
  try {
    return { value: await work };
  } catch (error) {
    if (!(error instanceof OperationalFetchError)) throw error;
    return { error };
  }
}

function requireSource(results: Observation<unknown>[]) {
  if (results.some(({ value }) => value !== undefined)) return;
  const errors = results.flatMap(({ error }) => error ? [error] : []);
  const failure = errors.find(({ status }) => status === 504) ?? errors[0];
  if (failure) throw failure;
}

function one(paper: Paper | null | undefined): Paper[] {
  return paper ? [paper] : [];
}

function fieldChecks(claim: Claim, paper?: Paper) {
  const checks = metrics(claim, paper);
  const fields = {
    title: status(claim.title, checks.title_similarity, (value) => value >= TITLE_THRESHOLD),
    authors: status(claim.authors, checks.author_surname_overlap, (value) => value === 1),
    year: status(claim.year, checks.year_delta, (value) => value === 0),
    venue: status(claim.venue, checks.venue_similarity, (value) => value >= TITLE_THRESHOLD),
  };
  return { checks, fields };
}

function verification(claim: Claim, records: RegistryRecords, selection: { match: Match; paper?: Paper },
  notice: Observation<boolean | null> = {}) {
  const { match, paper } = selection;
  const { checks, fields } = fieldChecks(claim, paper);
  const noticeRetraction = notice.value ?? null;
  const is_retracted = paper?.isRetracted === true || noticeRetraction === true ? true : paper?.isRetracted ?? noticeRetraction;
  const failures = REGISTRIES.filter((_, index) => records[index]!.error);
  let verdict: Verdict = "verified";
  if (!paper) verdict = match === "ambiguous_title" ? "ambiguous" : failures.length ? "unavailable" : "not_found";
  else if (is_retracted === true) verdict = "retracted";
  else if (Object.values(fields).some((field) => field === "mismatch" || field === "unavailable")) verdict = "mismatch";

  const not_tested = [...VERIFY_LIMITATIONS];
  not_tested.push(...failures);
  if (claim.authors) {
    not_tested.push("author_identity_disambiguation");
    if (paper?.authors.length && surnameEvidence(claim.authors, paper.authors).usedAbbreviation) {
      not_tested.push("full_family_name_agreement_for_abbreviated_author_match");
    }
  }
  REGISTRIES.forEach((source, index) => {
    const result = records[index]!;
    if (result.error?.status === 504) not_tested.push(`${source}_timeout`);
    if (!result.error && result.value === undefined) not_tested.push(`${source}_metadata_for_selected_work`);
  });
  if (paper?.doi && paper.isRetracted !== true && noticeRetraction === null) not_tested.push("crossref_retraction_notice");
  if (!claim.doi) not_tested.push("matches_outside_first_eight_results_per_registry");
  if (is_retracted === null) not_tested.push("retraction_status_for_selected_work");
  if (paper && !paper.title) not_tested.push("citation_formatting_without_indexed_title");
  if (Object.values(fields).includes("unavailable")) not_tested.push("claimed_fields_without_indexed_metadata");

  return {
    status: (failures.length || notice.error ? "partial" : "complete") as "partial" | "complete",
    verdict, match, is_retracted, metrics: checks, field_status: fields,
    canonical: paper ? publicPaper(paper) : null,
    retraction_evidence: {
      indexed_flag: paper?.isRetracted ?? null,
      crossref_retraction_notice: noticeRetraction,
    },
    source_results: REGISTRIES.map((source, index) => {
      const candidates = records[index]!.value;
      return { source, candidates: candidates?.length ?? null,
        matched_doi: paper?.doi && candidates ? candidates.some((item) => item.doi === paper.doi) : null };
    }),
    not_tested,
  };
}

async function verify(claim: Claim, api: Upstream, batch?: Observation<Map<string, Paper>>) {
  let records: RegistryRecords;
  let selection: { match: Match; paper?: Paper };
  let lookupNotice = true;
  if (claim.doi) {
    const doi = claim.doi;
    if (batch) {
      const openAlex: Observation<Paper[]> = batch.error ? { error: batch.error } : { value: one(batch.value?.get(doi)) };
      const indexed = openAlex.value?.[0];
      const needsCrossref = !indexed || indexed.isRetracted !== false ||
        Object.values(fieldChecks(claim, indexed).fields).some((field) => field === "mismatch" || field === "unavailable");
      const crossref = needsCrossref ? await observe(crossrefFind(api, doi).then(one)) : {};
      const dataCite = indexed || crossref.value?.length ? {} : await observe(dataCiteFind(api, doi).then(one));
      records = [crossref, openAlex, dataCite];
      lookupNotice = needsCrossref;
    } else {
      records = await Promise.all([
        observe(crossrefFind(api, doi).then(one)),
        observe(openAlexFind(api, doi).then((result) => one(result?.paper))),
        observe(dataCiteFind(api, doi).then(one)),
      ]);
    }
    const paper = records.flatMap(({ value }) => value ?? [])
      .reduce<Paper | undefined>((first, fallback) => first ? mergePapers(first, fallback) : fallback, undefined);
    selection = { paper, match: paper ? "doi" : "doi_not_found" };
  } else {
    const title = claim.title!;
    records = await Promise.all([
      observe(crossrefSearch(api, [title, ...(claim.authors ?? []).slice(0, 2)].join(" "), 8, true)),
      observe(openAlexList(api, { search: title }, 8)),
      observe(dataCiteSearch(api, title, 8)),
    ]);
    selection = candidate(claim, records.flatMap(({ value }) => value ?? []));
  }

  if (!batch) requireSource(records);
  const { paper } = selection;
  const notice = lookupNotice && paper?.doi && (paper.isRetracted !== true || (batch && records[0].value?.[0]?.isRetracted !== true))
    ? await observe(crossrefRetraction(api, paper.doi)) : {};
  return verification(claim, records, selection, notice);
}

function citationVelocity(counts: CitationYear[]) {
  const byYear = [...counts].sort((left, right) => right.year - left.year);
  const latest = byYear[0];
  const prior = latest ? byYear.find((count) => count.year === latest.year - 1) : undefined;
  const delta = latest && prior ? latest.cited_by_count - prior.cited_by_count : null;
  return {
    counts_by_year: byYear,
    latest_reported_year: latest?.year ?? null,
    latest_year_citations: latest?.cited_by_count ?? null,
    previous_year_citations: prior?.cited_by_count ?? null,
    year_over_year_delta: delta,
    year_over_year_percent: delta !== null && prior?.cited_by_count ? Math.round(10000 * delta / prior.cited_by_count) / 100 : null,
  };
}

function rankGraph(papers: Paper[]) {
  return papers.sort((left, right) => (right.citations ?? -1) - (left.citations ?? -1) ||
    compareText(left.openAlexId ?? "", right.openAlexId ?? ""));
}

async function graph(api: Upstream, id: string, limit: number) {
  const work = await openAlexFind(api, id, true);
  if (!work) {
    return { status: "not_found", work: null, referenced_count: null, referenced_works: [], citing_works: [], citation_velocity: null };
  }
  const openAlexId = work.paper.openAlexId!;
  const sorted = { sort: "cited_by_count:desc" };
  const [backward, forward] = await Promise.all([
    openAlexList(api, { ...sorted, filter: `cited_by:${openAlexId}` }, limit),
    openAlexList(api, { ...sorted, filter: `cites:${openAlexId}` }, limit),
  ]);
  return {
    status: "found", work: publicPaper(work.paper), referenced_count: work.referencedCount ?? null,
    referenced_works: rankGraph(backward).map(publicPaper), citing_works: rankGraph(forward).map(publicPaper),
    citation_velocity: citationVelocity(work.countsByYear),
  };
}

async function referenceAudit(references: Claim[], api: Upstream) {
  // DOI values containing filter delimiters use the individual lookup path.
  const dois = [...new Set(references.flatMap(({ doi }) => doi && !/[,|:]/.test(doi) ? [doi] : []))];
  const batched = new Set(dois);
  const batch = dois.length ? await observe(openAlexDoiBatch(api, dois)) : undefined;
  async function check(reference: Claim, index: number) {
    const attempted = await observe(verify(reference, api, reference.doi && batched.has(reference.doi) ? batch : undefined));
    const result = attempted.value ?? {
      ...verification(reference, [{}, {}, {}], { match: reference.doi ? "doi_not_found" : "no_close_title" }),
      status: "partial" as const, verdict: "unavailable" as const, not_tested: [...VERIFY_LIMITATIONS, ...REGISTRIES],
    };
    const flags: string[] = [];
    if (result.verdict === "not_found") flags.push("potentially_fabricated_reference");
    if (result.verdict === "unavailable") flags.push("upstream_unavailable");
    if (result.match === "ambiguous_title") flags.push("ambiguous_reference");
    if (result.field_status.year === "mismatch") flags.push("year_mismatch");
    if (result.field_status.authors === "mismatch") flags.push("author_mismatch");
    if (result.field_status.title === "mismatch") flags.push("title_mismatch");
    if (result.field_status.venue === "mismatch") flags.push("venue_mismatch");
    if (result.is_retracted === true) flags.push("retracted_reference");
    if (Object.values(result.field_status).includes("unavailable") && result.canonical) flags.push("indexed_metadata_missing");
    return { index, claim: reference, flags, ...result };
  }
  const results = await Promise.all(references.map(check));
  const summary = { verified: 0, mismatch: 0, not_found: 0, retracted: 0, ambiguous: 0, unavailable: 0 };
  for (const reference of results) summary[reference.verdict]++;
  if (summary.unavailable === results.length) {
    throw new OperationalFetchError("reference audit", "no reference could be checked due to upstream failures.");
  }
  const not_tested = [...new Set([...VERIFY_LIMITATIONS, "proof_of_fabrication_or_intent", ...results.flatMap((result) => result.not_tested)])];
  const status = results.some((result) => result.status === "partial") ? "partial" : "complete";
  return { result: { status, total: results.length, summary, references: results }, not_tested };
}

function interleave<T>(sources: T[][]): T[] {
  const items: T[] = [];
  for (let index = 0; index < Math.max(...sources.map((source) => source.length)); index++) {
    for (const source of sources) if (source[index] !== undefined) items.push(source[index]!);
  }
  return items;
}

export interface RunOptions extends UpstreamOptions { signal?: AbortSignal }

export function validateToolInput(tool: ToolName, input: unknown): void {
  switch (tool) {
    case "verify_doi_and_citation": claimInput(input); break;
    case "search_papers_structured": searchInput(input); break;
    case "citation_graph_expand": graphInput(input); break;
    case "check_reference_list": referencesInput(input); break;
  }
}

export async function runTool(tool: ToolName, input: unknown, options: RunOptions = {}) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), TOOL_DEADLINE_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const api = new Upstream(options, signal, Date.now() + TOOL_DEADLINE_MS);
  try {
    switch (tool) {
      case "verify_doi_and_citation": {
        const claim = claimInput(input);
        const { not_tested, ...result } = await verify(claim, api);
        options.signal?.throwIfAborted();
        return await makeReceipt({ tool, input: claim, sources: REGISTRIES, result, not_tested });
      }
      case "search_papers_structured": {
        const search = searchInput(input);
        const outcomes = await Promise.all([
          observe(openAlexList(api, { search: search.query }, search.limit)),
          observe(arxivSearch(api, search.query, search.limit)),
          observe(crossrefSearch(api, search.query, search.limit)),
        ]);
        requireSource(outcomes);
        options.signal?.throwIfAborted();
        const records = outcomes.map(({ value }) => value ?? []);
        const missing = SEARCH_SOURCES.filter((_, index) => outcomes[index]!.error);
        const papers = deduplicate(interleave(records)).slice(0, search.limit).map(publicPaper);
        const result = { status: missing.length ? "partial" : "complete", papers,
          counts_by_source: Object.fromEntries(SEARCH_SOURCES.map((source, index) => [source, outcomes[index]!.value?.length ?? null])) };
        return await makeReceipt({ tool, input: search, sources: SEARCH_SOURCES, result,
          not_tested: [...missing, "results_beyond_requested_upstream_pages", "pdf_url_reachability", "full_text_or_claim_grounding", "retraction_screening"] });
      }
      case "citation_graph_expand": {
        const request = graphInput(input);
        const result = await graph(api, request.id, request.limit);
        return await makeReceipt({ tool, input: request, sources: ["openalex"] as const, result,
          not_tested: ["citation_links_outside_openalex", "citation_relevance_or_quality", "calendar_year_completeness"] });
      }
      case "check_reference_list": {
        const references = referencesInput(input);
        const { result, not_tested } = await referenceAudit(references, api);
        options.signal?.throwIfAborted();
        return await makeReceipt({ tool, input: { references }, sources: REGISTRIES, result, not_tested });
      }
      default: throw new InvalidInputError("Unknown CitePulse tool.");
    }
  } catch (error) {
    if ((options.signal?.aborted || (controller.signal.aborted && !["check_reference_list", "search_papers_structured"].includes(tool))) &&
      !(error instanceof InvalidInputError)) {
      throw new OperationalFetchError("citepulse", "tool deadline exceeded or request cancelled.", true);
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

export type Receipt = Awaited<ReturnType<typeof runTool>>;
