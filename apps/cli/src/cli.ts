#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { boundedText } from "../../../packages/core/src/upstream.ts";
import { handleMcp, InvalidInputError, isToolName, publicError, rpcError, runTool, TOOL_NAMES } from "../../../packages/core/src/index.ts";
import { assembleBibtexCorpus, MAX_EXPORT_BYTES } from "./bibtex-export.ts";

const MAX_INPUT = 2 * 1024 * 1024;
const usage = `Usage\n  citepulse <tool> '<JSON object>'\n  citepulse <tool> -                     Read JSON from stdin\n  citepulse bibtex-export -              Export selected local BibTeX records\n  citepulse mcp-stdio                    Run an MCP server over stdin/stdout\n  citepulse --help\n\nTools\n${TOOL_NAMES.map((name) => `  ${name}`).join("\n")}\n`;

export async function runCli(args: string[]) {
  const [command, input] = args;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage);
    return;
  }
  if (command === "bibtex-export") {
    if (args.length !== 2 || input !== "-") throw new InvalidInputError("Use citepulse bibtex-export - with explicit JSON selections on stdin.");
    let payload: unknown;
    try {
      const body = await boundedText(new Response(Bun.stdin.stream()), MAX_INPUT);
      if (Buffer.byteLength(body) > MAX_INPUT) throw new RangeError();
      payload = JSON.parse(body) as unknown;
    } catch {
      throw new InvalidInputError("Expected a UTF-8 JSON corpus argument of at most 2 MiB on stdin.");
    }
    const result = await assembleBibtexCorpus(payload);
    const output = `${JSON.stringify(result, null, 2)}\n`;
    if (Buffer.byteLength(output) > MAX_EXPORT_BYTES) throw new InvalidInputError("Export output exceeds 4 MiB.");
    process.stdout.write(output);
    return;
  }
  const options = { openAlexApiKey: process.env.OPENALEX_API_KEY, crossrefMailto: process.env.CROSSREF_MAILTO };
  if (command === "mcp-stdio" && args.length === 1) {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let payload: unknown;
      try {
        if (Buffer.byteLength(line) > MAX_INPUT) throw new RangeError();
        payload = JSON.parse(line) as unknown;
      } catch {
        process.stdout.write(`${JSON.stringify(rpcError(null, -32700, "Expected a UTF-8 JSON message of at most 2 MiB."))}\n`);
        continue;
      }
      const response = await handleMcp(payload, options);
      if (response.body !== null) process.stdout.write(`${JSON.stringify(response.body)}\n`);
    }
    return;
  }
  if (!isToolName(command) || !input || args.length !== 2) throw new InvalidInputError("Use --help for available commands and argument formats.");
  let payload: unknown;
  try {
    const body = input === "-" ? await boundedText(new Response(Bun.stdin.stream()), MAX_INPUT) : input;
    if (Buffer.byteLength(body) > MAX_INPUT) throw new RangeError();
    payload = JSON.parse(body) as unknown;
  } catch {
    throw new InvalidInputError("Expected a UTF-8 JSON argument of at most 2 MiB.");
  }
  const result = await runTool(command, payload, options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.main) {
  await runCli(process.argv.slice(2)).catch((error) => {
    const failure = publicError(error);
    process.stderr.write(`${failure.code}: ${failure.message}\n`);
    process.exitCode = failure.status === 400 ? 2 : 1;
  });
}
