# CitePulse MCP

CitePulse checks academic citations against Crossref, OpenAlex, DataCite and arXiv. Give it a DOI, a title with authors and year, or a whole reference list, and it returns a JSON receipt: the indexed record it matched, a per-field verdict, retraction evidence, ready-made BibTeX and APA, and a SHA-256 digest of the result.

It is meant for researchers, editors and AI writing agents that need to catch wrong years, misspelled authors, retracted papers and citations that no index knows about. Matching is deterministic. No LLM is involved.

## Tools

| Tool | Arguments | What you get |
|---|---|---|
| `verify_doi_and_citation` | `doi` or `title`, optional `authors`, `year`, `venue` | Verdict, field-level checks, retraction evidence, canonical metadata, BibTeX and APA |
| `search_papers_structured` | `query`, optional `limit` (1 to 25, default 10) | Deduplicated records from OpenAlex, arXiv and Crossref |
| `citation_graph_expand` | `doi` or `openalex_id`, optional `limit` (1 to 25 per direction) | Incoming and outgoing OpenAlex citations plus year-over-year citation counts |
| `check_reference_list` | `references`: 1 to 25 items, each a DOI string or a citation object | One receipt with a verdict and flags for every reference |

Verdicts are `verified`, `mismatch`, `not_found`, `retracted`, `ambiguous` and `unavailable`. Field checks use `match`, `mismatch`, `unavailable` or `not_claimed`.

## Run it as an Actor

```json
{
  "tool": "check_reference_list",
  "arguments": {
    "references": [
      "10.1038/nature12373",
      { "title": "Attention Is All You Need", "authors": ["Ashish Vaswani"], "year": 2017 }
    ]
  }
}
```

A single DOI check is just `{ "tool": "verify_doi_and_citation", "arguments": { "doi": "10.1038/nature12373" } }`.

Start it from the Apify Console, or call the Apify API and get the receipt back in the response:

```bash
curl -X POST "https://api.apify.com/v2/acts/m1vj~citepulse-mcp/run-sync-get-dataset-items" \
  -H "Authorization: Bearer <YOUR_APIFY_TOKEN>" \
  -H "Content-Type: application/json" \
  -d @input.json
```

Each run writes one receipt to the default dataset.

## Connect over MCP (Standby)

In Apify Standby mode the Actor is a Streamable HTTP MCP server (protocol `2025-03-26`, batches of up to 10 messages):

```
https://m1vj--citepulse-mcp.apify.actor/mcp
```

```json
{
  "mcpServers": {
    "citepulse": {
      "url": "https://m1vj--citepulse-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer <YOUR_APIFY_TOKEN>" }
    }
  }
}
```

Standby also exposes:

- `POST /v1/{tool}` with the tool arguments as the JSON body
- `GET /openapi.json` (OpenAPI 3.0.2)
- `GET /.well-known/mcp.json` for discovery

`initialize`, `ping` and `tools/list` are free.

## Receipt

A `verify_doi_and_citation` receipt, trimmed for length:

```json
{
  "schema_version": "citepulse_receipt_v1",
  "tool": "verify_doi_and_citation",
  "input": { "doi": "10.1038/nature12373", "year": 2013 },
  "sources": ["crossref", "openalex", "datacite"],
  "result": {
    "status": "complete",
    "verdict": "verified",
    "match": "doi",
    "is_retracted": false,
    "field_status": { "title": "not_claimed", "authors": "not_claimed", "year": "match", "venue": "not_claimed" },
    "canonical": {
      "title": "<indexed title>",
      "authors": ["<indexed author>"],
      "year": 2013,
      "doi": "10.1038/nature12373",
      "bibtex": "@article{...}",
      "apa": "<formatted APA reference>"
    },
    "retraction_evidence": { "indexed_flag": false, "crossref_retraction_notice": false },
    "source_results": [
      { "source": "crossref", "candidates": 1, "matched_doi": true }
    ]
  },
  "not_tested": ["full_text_or_claim_grounding", "retractions_outside_openalex_and_crossref"],
  "receipt_sha256": "<64-hex sha256>"
}
```

- `result.status` is `complete`, or `partial` when one source failed and the answer rests on the rest. `not_tested` names whatever was skipped.
- `metrics` (omitted above) carries the title similarity score, author surname overlap and `year_delta` (indexed year minus claimed year). Exact normalized family or organization names take precedence; a unique abbreviated-family match can still count as overlap, not proof of author identity. See `not_tested` markers `author_identity_disambiguation` and, when present, `full_family_name_agreement_for_abbreviated_author_match`.
- `check_reference_list` adds a `summary` count per verdict and a `flags` array per reference, such as `year_mismatch`, `author_mismatch` or `retracted_reference`.
- `receipt_sha256` is the SHA-256 of the receipt as canonical JSON (keys sorted, no whitespace) without that field. It binds the receipt contents. Index data itself can change between requests.

## Pricing

Pay-per-event. You pay once per completed receipt. There is no start fee.

| Tool | Event | Price (USD) |
|---|---|---:|
| `verify_doi_and_citation` | `citation-verify` | $0.010 |
| `search_papers_structured` | `paper-search` | $0.005 |
| `citation_graph_expand` | `citation-graph` | $0.010 |
| `check_reference_list` | `reference-list-audit` | $0.020 |

A 25-reference audit is one `reference-list-audit` event.

## Errors and billing

Invalid inputs and runtime failures are never charged. The event is charged only after a receipt is produced.

- Invalid input (missing `doi` and `title`, more than 25 references, unknown fields) returns `400`.
- When outages leave no usable result, the call returns `502` or `504` with no charge. For a reference list, that means every reference came back `unavailable`.
- A `partial` receipt is still a result and is charged. It keeps everything that could be checked and lists the gaps in `not_tested`.
- Each tool call has a 30-second deadline.
- If Apify cannot confirm the charge, for instance because your spending limit is reached, the receipt is withheld and the call returns an error.

## Safety and privacy

- CitePulse only queries the four scholarly indexes, over HTTPS. It never fetches a URL from your input. Open-access PDF links appear as metadata and are not downloaded.
- Only the identifiers and citation fields you submit are sent to the indexes.
- arXiv requests are spaced at least three seconds apart, following arXiv's API terms.

## FAQ

**Does `not_found` mean the citation is fabricated?**
Not by itself. It means none of the indexes returned a match. Check the reference by hand before calling it fabricated. `proof_of_fabrication_or_intent` appears under `not_tested` on reference audits for this reason.

**How are title-only citations matched?**
Normalized token and adjacent-token overlap, checked against the first eight results from each registry. When either title contains C++, C#, F# or .NET, a conservative guard also compares ordered tokens within the corresponding language families, including bare C, F or NET. The markers can sit directly beside non-Latin scripts, as in 中文C++研究. It does not interpret scientific notation in general. Shared identifiers take precedence; title-based fallback grouping checks conflicting language evidence from all known shared-identifier peers. When the top two candidates score too close together, CitePulse returns `ambiguous` rather than guess.

**Does it check what a paper says?**
No. It verifies bibliographic metadata and retraction status. Claim grounding against full text is listed under `not_tested`.

**Can I paste a doi.org URL?**
Yes. `doi` accepts a bare DOI or a doi.org URL.
