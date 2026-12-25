import { expect, test } from "bun:test";
import { access, constants } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { makeReceipt } from "../packages/core/src/receipt.ts";
import { publicPaper } from "../packages/core/src/paper.ts";
import { TOOL_NAMES } from "../packages/core/src/index.ts";

const entry = fileURLToPath(new URL("../apps/cli/src/cli.ts", import.meta.url));
test("CLI bin entry remains executable", async () => {
  await access(entry, constants.X_OK);
});

const preload = fileURLToPath(new URL("./fixtures/block-cli-fetch.ts", import.meta.url));
async function childRun(args: string[], input = "") {
  const child = Bun.spawn([process.execPath, "--preload", preload, ...args], {
    env: { PATH: process.env.PATH ?? "", OPENALEX_API_KEY: "fiction-only", CROSSREF_MAILTO: "fixture@example.invalid" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  if (input) child.stdin.write(input);
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 4000);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { status, stdout, stderr };
  } finally { clearTimeout(timer); }
}
const cli = (args: string[], input = "") => childRun([entry, ...args], input);
async function fixtureReceipt() {
  const paper = publicPaper({ source: "crossref", kind: "article", title: "Synthetic methods", authors: [{name: "Zoe Zed", family: "Zed", given: "Zoe"}], year: 2024, doi: "10.1234/fiction-cli", venue: "Example Journal" });
  const not_tested = ["full_text_or_claim_grounding", "retractions_outside_openalex_and_crossref"];
  const receipt = await makeReceipt({tool:"verify_doi_and_citation",input:{doi:paper.doi},sources:["crossref","openalex","datacite"],not_tested,
    result:{status:"complete",verdict:"verified",match:"doi",is_retracted:false,canonical:paper,metrics:{title_similarity:null,author_surname_overlap:null,year_delta:null,venue_similarity:null},field_status:{title:"not_claimed",authors:"not_claimed",year:"not_claimed",venue:"not_claimed"},retraction_evidence:{indexed_flag:false,crossref_retraction_notice:false},source_results:[{source:"crossref",candidates:1,matched_doi:true},{source:"openalex",candidates:0,matched_doi:false},{source:"datacite",candidates:0,matched_doi:false}]}});
  return {receipt,paper,not_tested};
}
test("CLI fetch preload rejects harmless data URL before fetch", async () => {
  expect(await childRun(["-e", 'await fetch("data:,fixture")'])).toEqual({status:86,stdout:"",stderr:"TEST_BLOCKED_FETCH\n"});
});
test("CLI local export returns explicit mapping and never fetches", async () => {
  const {receipt,paper,not_tested}=await fixtureReceipt();
  const result=await cli(["bibtex-export","-"],JSON.stringify({receipts:[receipt],select:[{receipt:0,path:"/result/canonical"}]}));
  expect(result.status).toBe(0);expect(result.stderr).toBe("");
  const output=JSON.parse(result.stdout);
  expect(Object.keys(output).sort()).toEqual(["bibtex","key_scheme","mappings","schema_version"]);
  expect(output).toMatchObject({schema_version:"citepulse_bibtex_export_v1",key_scheme:"stable-v1",mappings:[{receipt:0,path:"/result/canonical",receipt_sha256:receipt.receipt_sha256,source_tool:"verify_doi_and_citation",legacy_key:"zed2024synthetic",evidence:{status:"complete",verdict:"verified",is_retracted:false,not_tested}}]});
  expect(output.mappings).toHaveLength(1);
  const mapping=output.mappings[0];
  expect(typeof mapping.warning).toBe("string");
  expect(typeof mapping.stable_key).toBe("string");
  expect(mapping.stable_key).not.toBe(mapping.legacy_key);
  expect(output.bibtex.trimEnd()).toBe(paper.bibtex!.replace("@article{"+mapping.legacy_key+",","@article{"+mapping.stable_key+","));
});
for(const args of [["bibtex-export"],["bibtex-export","ignored.json"],["bibtex-export","{}"],["bibtex-export","-","extra"]]){
  test("CLI export rejects malformed args "+JSON.stringify(args),async()=>{
    const result=await cli(args);expect(result.status).toBe(2);expect(result.stdout).toBe("");expect(result.stderr).toMatch(/^INVALID_INPUT: Use citepulse bibtex-export -/);
  });
}
test("CLI export rejects malformed stdin and selection without partial stdout",async()=>{
  const bad=await cli(["bibtex-export","-"],"{invalid");expect(bad.status).toBe(2);expect(bad.stdout).toBe("");expect(bad.stderr).toMatch(/^INVALID_INPUT: Expected a UTF-8 JSON corpus argument/);
  const {receipt}=await fixtureReceipt();
  const wrong=await cli(["bibtex-export","-"],JSON.stringify({receipts:[receipt],select:[{receipt:0,path:"/input"}]}));
  expect(wrong.status).toBe(2);expect(wrong.stdout).toBe("");expect(wrong.stderr).toMatch(/^INVALID_INPUT:/);
});
test("CLI rejects contradictory titles and selection overflow without partial stdout", async () => {
  const { receipt, paper } = await fixtureReceipt();
  const { receipt_sha256, ...payload } = receipt;
  const changed = await makeReceipt({ ...payload, result: { ...payload.result, canonical: { ...paper, title: "Other" } } });
  const first = { receipt: 0, path: "/result/canonical" };
  for (const [select, message] of [
    [[first, { ...first, receipt: 1 }], "Indexed title"],
    [Array(257).fill(first), "256 selections"],
  ] as const) {
    const result = await cli(["bibtex-export", "-"], JSON.stringify({ receipts: [receipt, changed], select }));
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toStartWith("INVALID_INPUT:");
    expect(result.stderr).toContain(message);
  }
});

test("CLI also bounds formatted mapping output before writing any bytes", async () => {
  const { receipt } = await fixtureReceipt();
  const { receipt_sha256, ...payload } = receipt;
  const expanded = await makeReceipt({ ...payload, not_tested: Array(2_000).fill("x") });
  const select = Array(160).fill({ receipt: 0, path: "/result/canonical" });
  const result = await cli(["bibtex-export", "-"], JSON.stringify({ receipts: [expanded], select }));
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Export output exceeds 4 MiB");
});

test("local export help does not expand MCP tool discovery",async()=>{
  const help=await cli(["--help"]);expect(help.status).toBe(0);expect(help.stderr).toBe("");
  expect(help.stdout).toContain("citepulse bibtex-export -");expect(help.stdout).toContain("citepulse <tool> -");expect(help.stdout).toContain("citepulse mcp-stdio");
  for(const name of TOOL_NAMES)expect(help.stdout).toContain("  "+name+"\n");
  const listed=await cli(["mcp-stdio"],'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  expect(listed.status).toBe(0);expect(listed.stderr).toBe("");
  const lines=listed.stdout.trim().split("\n");expect(lines).toHaveLength(1);expect(JSON.parse(lines[0]!).result.tools.map(({name}:{name:string})=>name)).toEqual(TOOL_NAMES);
});
