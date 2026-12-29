# CitePulse MCP

**[Prepare a bibliography check](https://m1vj.github.io/agentic-proof-web/tools/#references)** by pasting up to 25 DOIs, one per line. To compare titles, paste the DOI and title columns together from a spreadsheet. For one paper, use the [single citation form](https://m1vj.github.io/agentic-proof-web/tools/#citepulse).

DOI arguments are identifiers, not citation prose. Direct bare DOI input (including a structured JSON `doi` field) retains terminal periods, semicolons and commas; omit punctuation that belongs only to the surrounding sentence. For a pasted resolver URL, literal trailing `.,;` are treated as prose; percent-encode meaningful terminal punctuation (`%2E`, `%3B`, or `%2C`). For example, the fictional `https://doi.org/10.99999/demo%2E` denotes `10.99999/demo.`. URL paths are decoded once. Keep the original encoded URL when re-editing a DOI in the browser preparer.

Both forms prepare JSON for free in your browser. Review the data before sharing it. [CitePulse on Apify](https://apify.com/m1vj/citepulse-mcp) charges $0.020 per list audit event or $0.010 per single citation event. Partial results can also be billed. Confirm current pricing before starting.

CitePulse checks citations against academic indexes and returns a JSON receipt with the match, field-level evidence and a SHA-256 digest. It runs as an Apify Standby Actor, Cloudflare Worker or local CLI. It queries Crossref, OpenAlex, arXiv and DataCite over HTTPS. PDF links are metadata only.

| Tool | Arguments | Apify event | USD |
| --- | --- | --- | ---: |
| `verify_doi_and_citation` | `doi` or `title`, optional `authors`, `year`, `venue` | `citation-verify` | 0.010 |
| `search_papers_structured` | `query`, optional `limit` (1–25) | `paper-search` | 0.005 |
| `citation_graph_expand` | `doi` or `openalex_id`, optional `limit` (1–25 per direction) | `citation-graph` | 0.010 |
| `check_reference_list` | `references` with 1–25 DOI strings or citation objects | `reference-list-audit` | 0.020 |

## Run locally

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run cli verify_doi_and_citation '{"doi":"10.1038/nature12373"}'
bun run worker:dev --var CITEPULSE_PAYMENT_MODE:disabled
```

For a local MCP client, set the command to `bun` and pass the absolute path to `apps/cli/src/cli.ts` followed by `mcp-stdio`. The root Dockerfile packages the same stdio server. The CLI also accepts JSON on standard input when the argument is `-`.

### Export selected saved receipts locally

Legacy BibTeX citation keys are convenience labels, not persistent work IDs. Distinct works can share one key. Do not silently rename citations in an existing bibliography. For a **new** bibliography assembled from saved v1 receipts, explicitly select records for the local `stable-v1` export:

Run this example in Bash with `jq` installed.

```bash
(
  set -o pipefail
  output_dir=$(mktemp -d ./citepulse-export.XXXXXX) &&
  jq -s '{receipts: ., select: [{receipt: 0, path: "/result/canonical"}]}' saved-receipt.json | bun run cli bibtex-export - > "$output_dir/export.json" &&
  jq -er '.bibtex' "$output_dir/export.json" > "$output_dir/bibliography.bib" &&
  printf 'Export completed in %s\n' "$output_dir"
)
```

This example creates a fresh output directory and writes the bibliography only after the exporter succeeds, preserving any previous export files. The local command accepts JSON on stdin only, checks selected receipt digests, and prints the separate BibTeX corpus and legacy-to-stable-key mappings. A matching digest checks parsed receipt consistency, not origin, citation accuracy or freshness. All records must be explicitly selected: use `/result/canonical` for verification, `/result/references/0/canonical` for an audit row, `/result/papers/0` for search, or `/result/work`, `/result/referenced_works/0`, `/result/citing_works/0` for a found citation graph. Indices are zero-based. Input is bounded to 2 MiB. No provider calls, receipt mutations, new API fields or automatic migration.

Each export accepts up to 256 selections, including repeats. Identical entries share one key and one bibliography entry. Each selection keeps its own mapping. The combined selected records and evidence (compact UTF-8 JSON, counting each occurrence) and the final JSON output each have a 4 MiB limit. Split larger exports into smaller batches. If a limit is exceeded or an indexed title disagrees with its escaped BibTeX title, the CLI exits with code 2 and writes no partial output.

The versioned keys use exact indexed identifier namespaces when available, falling back to the issued bibliography metadata. Metadata corrections or stronger identifiers can change a fallback key. Conflicting content for one identity is rejected before output. Review the mappings, evidence and retraction warnings, and update in-text keys together only if you choose to migrate a bibliography. The exporter preserves the issued entry fields. It neither parses arbitrary BibTeX nor sanitizes TeX. Unsupported generated entry shapes are rejected and incomplete metadata remains incomplete. Do not compile untrusted bibliography text.

```sh
curl -sS http://localhost:8787/v1/check_reference_list \
  -H 'Content-Type: application/json' \
  -d '{"references":["10.1038/nature12373",{"title":"Attention Is All You Need","authors":["Ashish Vaswani"],"year":2017}]}'
```

Both HTTP runtimes expose Streamable HTTP MCP at `POST /mcp`, REST at `POST /v1/<tool>`, discovery at `GET /.well-known/mcp.json` and OpenAPI 3.0.2 at `GET /openapi.json` for imports such as RapidAPI. The `2025-03-26` MCP transport accepts batches of up to 10 messages. Apify handles authentication of Standby callers. All runtimes accept `OPENALEX_API_KEY` and `CROSSREF_MAILTO`. Crossref defaults to `contact@m1vj.com`.

The Worker defaults to `CITEPULSE_PAYMENT_MODE=hybrid`, with `api_key`, `x402` and `disabled` available. Set `CITEPULSE_API_KEYS_SHA256` to a comma-separated list of SHA-256 digests for credentials sent via `Authorization: Bearer`, `X-API-Key` or `X-RapidAPI-Proxy-Secret`. To enable x402, configure `CITEPULSE_X402_PAY_TO` and `CITEPULSE_X402_FACILITATOR_URL`. The default asset is Base mainnet USDC. Each x402 request may contain one paid tool call.

For local Standby development, run `CITEPULSE_ACTOR_MODE=standby CITEPULSE_OFFLINE_DEV=1 bun apps/apify-actor/src/main.ts`. In single-run mode, the Actor reads `{ "tool": "…", "arguments": { … } }` and writes the completed receipt to its default dataset. Configure the four event prices from `apps/apify-actor/.actor/pay_per_event.json` in Apify Console. Leave automatic start, platform usage and dataset-item charges disabled for tool-event-only pricing. Multi-tenant Standby charges are associated with Apify’s request ID. The service returns `402` if it cannot confirm one charged event.

## Read a receipt

- `verified`, `mismatch`, `not_found`, `retracted`, `ambiguous` and `unavailable` describe verification outcomes. See `field_status` for the checks on a selected record and `not_tested` for skipped or unavailable sources. Treat `not_found` as an index result and check the citation before describing it as fabricated.
- For `check_reference_list`, read `result.status` and each row in `result.references`. `verdict` is the verification outcome; `match` describes matching, not evidence completeness. A row with `status: "partial"` has an operational registry or retraction-check failure; even `complete` does not guarantee every registry was queried. Inspect row `source_results` and `not_tested`; a null candidate count is not zero. For example, in a fictional audit, 25 verified rows (24 partial) give `result.summary.verified` = 25 and `result.status` = `"partial"`. Separately, an incomplete miss can have `match: "doi_not_found"`, `verdict: "unavailable"` and `status: "partial"`. Do not treat it as not-found or fabrication. Keep any positive retraction warning and review missing evidence before relying on the outcome.
- Title scores combine normalized token and adjacent-token overlap. When either title contains C++, C#, F# or .NET, a conservative guard also compares ordered tokens within the corresponding language families, including bare C, F or NET. The markers can sit directly beside non-Latin scripts, as in 中文C++研究. It does not interpret scientific notation in general. Shared identifiers still take precedence; weak title-based grouping checks conflicting language evidence from all known shared-identifier peers. Author surname overlap uses exact normalized family or organization names first and may credit a unique abbreviated-family match. It is not an author identity check: see `not_tested` markers `author_identity_disambiguation` and, when present, `full_family_name_agreement_for_abbreviated_author_match`. `year_delta` is indexed year minus claimed year. Title-only verification checks the first eight results per registry and withholds a match when leading candidates tie closely.
- Bibliographic data comes from the selected metadata record and same-work matches. The BibTeX and plain-text APA renderers use the indexed fields available. Annual graph metrics compare the latest two consecutive years when both have reported counts. The latest year can be partial.
- Compute `receipt_sha256` over UTF-8 canonical JSON after removing `receipt_sha256`. Sort object keys lexicographically by UTF-16 code unit, retain array order and use JSON serialization without whitespace. The digest binds receipt contents. Index data can change between requests.
- Invalid input returns `400`. When service outages prevent any usable result, the tool returns `502` or `504` without an Apify charge. A partial receipt preserves usable results and identifies missing evidence. Completed and partial receipts can be billed.

OpenAlex meters API usage, including requests under its free allowance. An audit uses one OpenAlex request for up to 25 DOIs and looks up missing or disputed records individually. Fallback-heavy audits may exceed Workers Free’s subrequest limit. Crossref and arXiv each use one active request per process or Worker isolate. arXiv starts are at least three seconds apart. Follow the [OpenAlex API limits](https://help.openalex.org/api/llm-quick-reference/), [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [arXiv API terms](https://info.arxiv.org/help/api/tou.html).

## License

MIT. Copyright (c) 2026 Vj Mabansag.
