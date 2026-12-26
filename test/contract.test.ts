// Drift tests: the packaged Skill must match the SparkRay wire contract. An agent executes these
// files literally with the user's money, so every path, field and snippet is checked here, offline.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { getBundledSkillPath } from "../src/skill/index.js";

const ROOT = path.resolve(await getBundledSkillPath(), "..", "..");
const SKILL_FILES = [
  "skills/sparkray/SKILL.md",
  "skills/sparkray/references/api-workflows.md",
  "skills/sparkray/references/safety.md",
];
const DOC_FILES = [...SKILL_FILES, "README.md"];

async function read(file: string): Promise<string> {
  return readFile(path.join(ROOT, file), "utf8");
}

interface Block {
  file: string;
  lang: string;
  code: string;
}

function codeBlocks(file: string, markdown: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  for (const line of markdown.split("\n")) {
    const fence = /^```(\S*)\s*$/.exec(line);
    if (fence !== null) {
      if (current === undefined) current = { file, lang: fence[1] ?? "", code: "" };
      else {
        blocks.push(current);
        current = undefined;
      }
    } else if (current !== undefined) current.code += `${line}\n`;
  }
  assert.equal(current, undefined, `${file}: unclosed code fence`);
  return blocks;
}

async function allBlocks(files: string[]): Promise<Block[]> {
  const blocks: Block[] = [];
  for (const file of files) blocks.push(...codeBlocks(file, await read(file)));
  return blocks;
}

// Every route the contract has. `{}` stands for one path parameter.
const ALLOWED_PATHS = new Set([
  "/v1",
  "/v1/*",
  "/api/v1/*",
  "/v1/tasks",
  "/v1/tasks/{}",
  "/v1/tasks/{}/content",
  "/api/v1/jobs",
  "/api/v1/jobs/quote",
  "/api/v1/jobs/createTask",
  "/api/v1/jobs/recordInfo",
  "/api/v1/jobs/purge",
  "/api/v1/jobs/retry",
  "/api/v1/jobs/stream",
  "/api/v1/chat/credit",
  "/api/v1/usage",
  "/api/v1/models",
  "/api/v1/models/{}",
  "/console/v1/catalog/models",
  "/console/v1/catalog/models/{}",
  "/api/v1/common/upload-url",
  "/api/v1/files/{}/commit",
  "/api/v1/files/import",
  "/api/v1/common/download-url",
  "/api/v1/assets/usage",
  "/api/v1/assets/entities",
  "/api/v1/assets/entities/{}",
  "/api/v1/prompts/enhance",
  "/console/v1/catalog/prompt-enhance",
  "/api/v1/assets",
  "/api/v1/assets/{}",
  "/v1/models",
  "/v1/models/{}",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
  "/v1/embeddings",
  "/v1/audio/speech",
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/videos",
  "/v1/videos/{}",
  "/v1/videos/{}/content",
]);

void test("both guides cover Library V2, paid rewrites and Messages authentication", async () => {
  for (const file of SKILL_FILES.slice(0, 2)) {
    const text = await read(file);
    for (const term of ["assets/usage", "assets/entities/{id}", "kind=character", "prompts/enhance", "x-api-key", "POST /v1/messages"])
      assert.ok(text.includes(term), `${file} misses ${term}`);
  }
});

function apiPaths(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(
    /(?<![A-Za-z0-9])\/(?:api\/v1|console\/v1|v1)(?:\/[A-Za-z0-9_{}$*-]+)*/g,
  )) {
    const normalized = match[0]
      .split("/")
      // A trailing "}" closes a shell expansion such as ${MODEL:?… /v1/models}, not the path.
      .map((segment) =>
        segment.endsWith("}") && !segment.includes("{") ? segment.slice(0, -1) : segment,
      )
      .map((segment) => (/^\{.*\}$/.test(segment) || segment.startsWith("$") ? "{}" : segment))
      .join("/");
    found.push(normalized);
  }
  return found;
}

void test("every API path the Skill and README mention is in the contract route table", async () => {
  const unknown: string[] = [];
  let count = 0;
  for (const file of DOC_FILES) {
    for (const found of apiPaths(await read(file))) {
      count += 1;
      if (!ALLOWED_PATHS.has(found)) unknown.push(`${file}: ${found}`);
    }
  }
  assert.ok(count > 20, "the path scan found too few paths; the extractor is broken");
  assert.deepEqual(unknown, []);
});

const FORBIDDEN: [RegExp, string][] = [
  [/quoteId|quote_id/, "quote IDs do not exist"],
  [/maxCharge|max_charge|maximum charge/i, "quotes have no maximum charge field"],
  [/v1beta/, "there is no third dialect"],
  [
    /\/characters|collectionId|\bpersonas?\b/i,
    "not in the route table",
  ],
  [/\/cancel\b|cancelTask|\.cancel\(/, "there is no cancel endpoint"],
  [/\bcredits\b/i, "pricing is a USD balance"],
  [/task\.completed|actualCost/, "not a webhook event or field"],
  [/price (?:is )?locked|locks? (?:in )?the price|locked-in/i, "a quote is an estimate"],
  [/idempoten[^.]*\b24[- ]hours?\b/i, "idempotency keys have no documented window"],
  [
    /\.data\.items[^\n]*\/v1\/models(?!\/)|\/v1\/models["\s][^\n]*\.data\.items/,
    "/v1/models is .data[]",
  ],
  [/retentionSeconds|40003|40310|5030[12]/, "not in the contract"],
  [/fully compatible/i, "only registered routes may be claimed"],
];

void test("removed routes, quote-ID fields and other non-contract terms are absent", async () => {
  const hits: string[] = [];
  for (const file of DOC_FILES) {
    const text = await read(file);
    for (const [pattern, why] of FORBIDDEN) {
      const match = pattern.exec(text);
      if (match !== null) hits.push(`${file}: "${match[0]}" (${why})`);
    }
  }
  assert.deepEqual(hits, []);
});

void test("SKILL.md frontmatter names the skill and says when to load it", async () => {
  const skill = await read("skills/sparkray/SKILL.md");
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1];
  assert.ok(frontmatter !== undefined, "frontmatter missing");
  assert.match(frontmatter, /^name: sparkray$/m);
  const description = /^description:\s*\n((?: {2}.*\n?)+)/m.exec(frontmatter)?.[1];
  assert.ok(description !== undefined, "description missing");
  const text = description.replace(/\s+/g, " ").trim();
  assert.ok(text.length > 100 && text.length <= 1024, `description length ${text.length}`);
  assert.match(text, /api\.sparkray\.ai/);
  assert.match(text, /SPARKRAY_API_KEY/);
  assert.doesNotMatch(text, /:\s/, "a colon followed by a space would break the plain YAML scalar");
});

void test("SKILL.md encodes the spend guard and the unified task lifecycle", async () => {
  const skill = await read("skills/sparkray/SKILL.md");
  for (const required of [
    "POST /api/v1/jobs/quote",
    "POST /v1/tasks",
    "GET /v1/tasks/{taskId}",
    "GET /v1/models",
    ".data[].id",
    ".data.inputSchema",
    "data.amountUsd",
    "data.amount",
    "data.maxAmountUsd",
    "`expectedCost`",
    "`Idempotency-Key`",
    "review the updated price",
    "review_pending",
    "`settled`",
    "contentState",
    ".taskId",
    "SPARKRAY_API_KEY",
    "DELETE /v1/tasks/{taskId}/content",
  ]) {
    assert.ok(skill.includes(required), `SKILL.md must mention ${required}`);
  }
  assert.match(skill, /Never treat a missing\s+amount as `0`/);
  assert.match(skill, /\*\*same\*\* `Idempotency-Key`/);
});

void test("every JSON block parses and every bash block is strict, syntactically valid and keeps quote and spend apart", async () => {
  const blocks = await allBlocks(DOC_FILES);
  const bash = blocks.filter((block) => block.lang === "bash" || block.lang === "sh");
  assert.ok(bash.length >= 7);
  for (const block of blocks.filter((b) => b.lang === "json")) {
    assert.doesNotThrow(() => JSON.parse(block.code), `${block.file}: invalid JSON block`);
  }
  const paid = /-X POST "\$BASE\/(?:v1\/tasks|api\/v1\/jobs\/(?:createTask|retry|stream))"/;
  for (const block of bash) {
    const where = `${block.file}:\n${block.code.slice(0, 200)}`;
    const code = block.code.split("\n").filter((line) => !line.trimStart().startsWith("#"));
    if (/curl|\bsr\b/.test(block.code)) {
      assert.equal(
        code.find((line) => line.trim() !== ""),
        "set -euo pipefail",
        `strict mode first: ${where}`,
      );
    }
    // The key must never be expanded on a command line.
    assert.doesNotMatch(
      block.code,
      /Bearer \$SPARKRAY_API_KEY|Bearer \$\{SPARKRAY_API_KEY\}/,
      where,
    );
    assert.doesNotMatch(block.code, /echo[^\n]*SPARKRAY_API_KEY/, where);
    if (paid.test(block.code)) {
      assert.match(block.code, /^# PAID: /, `paid block must be labelled: ${where}`);
      assert.doesNotMatch(
        block.code,
        /\/api\/v1\/jobs\/quote/,
        `quote and paid create share a block: ${where}`,
      );
      assert.match(
        block.code,
        /EXPECTED_COST:\?/,
        `paid block must require the approved amount: ${where}`,
      );
      assert.match(block.code, /Idempotency-Key: \$IDEMPOTENCY_KEY/, where);
    }
    if (/\/api\/v1\/jobs\/quote/.test(block.code)) {
      assert.match(block.code, /^# FREE: /, where);
      assert.doesNotMatch(block.code, /estimatedCost|expiresAt|quoteId/, where);
    }
    const checked = await run("bash", ["-n"], { input: block.code });
    assert.equal(checked.code, 0, `bash -n failed: ${checked.stderr}\n${where}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Execute the quote, create and poll blocks against a local stub of the API.

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { cwd: options.cwd, env: options.env ?? process.env, timeout: 30_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

const tools = await Promise.all(
  ["bash", "curl", "jq", "uuidgen"].map((tool) => run("bash", ["-c", `command -v ${tool}`])),
);
const missingTools = tools.some((result) => result.code !== 0);

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

async function withStub(
  handler: (seen: Seen, response: ServerResponse) => void,
  work: (base: string, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const entry = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      };
      seen.push(entry);
      handler(entry, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "X-SparkRay-Request-Id": "req_test",
  });
  response.end(JSON.stringify(body));
}

async function workflowBlock(marker: RegExp): Promise<string> {
  const blocks = (await allBlocks(["skills/sparkray/references/api-workflows.md"])).filter(
    (block) => block.lang === "bash" && marker.test(block.code),
  );
  assert.equal(blocks.length, 1, `expected exactly one block matching ${marker}`);
  return (blocks[0] as Block).code;
}

const KEY = "sk-sr-test_0000";
const MODEL = "acme/test-model/text-to-image";
const INPUT = { prompt: "a red bicycle", n: 1 };

async function runBlock(
  code: string,
  base: string,
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  const directory = await mkdtemp(path.join(tmpdir(), "sparkray-snippet-"));
  try {
    await writeFile(path.join(directory, "input.json"), JSON.stringify(INPUT), "utf8");
    await writeFile(path.join(directory, "block.sh"), code, "utf8");
    return await run("bash", ["block.sh"], {
      cwd: directory,
      env: {
        PATH: process.env.PATH ?? "",
        SPARKRAY_API_KEY: KEY,
        SPARKRAY_BASE_URL: base,
        MODEL,
        ...extraEnv,
      },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function quoteEnvelope(data: Record<string, unknown>) {
  return {
    code: 200,
    msg: "success",
    data: { model: MODEL, currency: "USD", priceType: "estimate", ...data },
  };
}

void test(
  "quote block: fails closed on every unusable quote and enforces a budget",
  { skip: missingTools && "bash, curl, jq or uuidgen missing" },
  async () => {
    const quote = await workflowBlock(/\/api\/v1\/jobs\/quote/);
    const cases: {
      data: Record<string, unknown> | "503";
      env?: Record<string, string>;
      ok: boolean;
      expect: RegExp;
    }[] = [
      {
        data: { amountUsd: "0.050000000", amount: "0.050000000" },
        ok: true,
        expect: /Quoted 0\.050000000 USD \(worst case 0\.050000000 USD\)/,
      },
      { data: { amount: "0.25" }, ok: true, expect: /Quoted 0\.25 USD/ },
      { data: {}, ok: false, expect: /No usable quote \(amountUsd: missing\)/ },
      { data: { amountUsd: "" }, ok: false, expect: /No usable quote/ },
      { data: { amountUsd: "0" }, ok: false, expect: /No usable quote/ },
      { data: { amountUsd: "0.000000000" }, ok: false, expect: /No usable quote/ },
      { data: { amountUsd: "-1.00" }, ok: false, expect: /No usable quote/ },
      { data: { amountUsd: "abc" }, ok: false, expect: /No usable quote/ },
      { data: { amountUsd: 0.05 }, ok: false, expect: /No usable quote/ },
      {
        data: { amountUsd: "0.1", maxAmountUsd: "0.4" },
        env: { MAX_COST_USD: "0.3" },
        ok: false,
        expect: /Worst case 0\.4 USD is above the budget of 0\.3 USD/,
      },
      {
        data: { amountUsd: "0.1", maxAmountUsd: "0.4" },
        env: { MAX_COST_USD: "0.4" },
        ok: true,
        expect: /worst case 0\.4 USD/,
      },
      {
        data: { amountUsd: "0.1", maxAmountUsd: "garbage" },
        env: { MAX_COST_USD: "0.1" },
        ok: true,
        expect: /worst case 0\.1 USD/,
      },
      {
        data: { amountUsd: "0.5" },
        env: { MAX_COST_USD: "0.499999999" },
        ok: false,
        expect: /above the budget/,
      },
      { data: "503", ok: false, expect: /pricing is temporarily unavailable/ },
    ];
    for (const testCase of cases) {
      await withStub(
        (_seen, response) =>
          testCase.data === "503"
            ? json(response, 503, {
                code: 503,
                msg: "pricing is temporarily unavailable; please retry shortly",
                request_id: "req_test",
              })
            : json(response, 200, quoteEnvelope(testCase.data)),
        async (base, seen) => {
          const result = await runBlock(quote, base, testCase.env);
          const label = JSON.stringify(testCase);
          assert.equal(
            result.code === 0,
            testCase.ok,
            `${label}\n${result.stdout}${result.stderr}`,
          );
          assert.match(result.stdout + result.stderr, testCase.expect, label);
          assert.equal(seen.length, 1, "the quote block makes exactly one request");
          const request = seen[0] as Seen;
          assert.equal(request.method, "POST");
          assert.equal(request.url, "/api/v1/jobs/quote");
          assert.equal(request.headers.authorization, `Bearer ${KEY}`);
          assert.deepEqual(JSON.parse(request.body), { model: MODEL, input: INPUT });
          assert.doesNotMatch(result.stdout + result.stderr, new RegExp(KEY));
        },
      );
    }
  },
);

void test(
  "create block: refuses without an approved amount and sends expectedCost with a stable Idempotency-Key",
  { skip: missingTools && "bash, curl, jq or uuidgen missing" },
  async () => {
    const create = await workflowBlock(/-X POST "\$BASE\/v1\/tasks"/);
    await withStub(
      (seen, response) =>
        JSON.parse(seen.body).expectedCost === "0.050000000"
          ? json(response, 202, {
              taskId: "sr_test1",
              id: "sr_test1",
              model: MODEL,
              state: "queued",
              estimatedCost: "0.050000000",
              createdAt: "2026-12-12T00:00:00Z",
            })
          : json(response, 409, {
              error: {
                message: "review the updated price",
                type: "api_error",
                code: "task_creation_failed",
                param: null,
              },
            }),
      async (base, seen) => {
        const refused = await runBlock(create, base);
        assert.notEqual(refused.code, 0);
        assert.match(refused.stderr, /EXPECTED_COST/);
        assert.equal(seen.length, 0, "nothing is sent without an approved amount");

        const first = await runBlock(create, base, { EXPECTED_COST: "0.050000000" });
        assert.equal(first.code, 0, first.stderr);
        assert.match(
          first.stdout,
          /taskId: sr_test1 {2}state: queued {2}reserved: 0\.050000000 USD/,
        );
        const key = /Idempotency-Key: ([0-9a-f-]{36})/.exec(first.stdout)?.[1];
        assert.ok(key !== undefined, first.stdout);
        const request = seen[0] as Seen;
        assert.equal(request.url, "/v1/tasks");
        assert.equal(request.headers["idempotency-key"], key);
        assert.equal(request.headers.authorization, `Bearer ${KEY}`);
        assert.deepEqual(JSON.parse(request.body), {
          model: MODEL,
          input: INPUT,
          expectedCost: "0.050000000",
        });

        // Re-running after an unclear outcome reuses the recorded key.
        const again = await runBlock(create, base, {
          EXPECTED_COST: "0.050000000",
          IDEMPOTENCY_KEY: key,
        });
        assert.equal(again.code, 0, again.stderr);
        assert.equal((seen[1] as Seen).headers["idempotency-key"], key);

        const changed = await runBlock(create, base, { EXPECTED_COST: "0.040000000" });
        assert.notEqual(changed.code, 0);
        assert.match(changed.stderr, /review the updated price/);
      },
    );
  },
);

void test(
  "poll block: keeps polling through review_pending and stops on a terminal state",
  { skip: missingTools && "bash, curl, jq or uuidgen missing" },
  async () => {
    const poll = await workflowBlock(/WAIT_SECONDS/);
    let calls = 0;
    await withStub(
      (_seen, response) => {
        calls += 1;
        const base = {
          taskId: "sr_test1",
          model: MODEL,
          createdAt: "2026-12-12T00:00:00Z",
          deadlineAt: "2026-12-12T00:20:00Z",
          contentState: "present",
        };
        if (calls === 1)
          json(response, 200, {
            ...base,
            state: "queued",
            cost: "0.05",
            settled: false,
            errorCode: "review_pending",
          });
        else
          json(response, 200, {
            ...base,
            state: "succeeded",
            cost: "0.048",
            settled: true,
            output: { images: [{ url: "https://example.invalid/x.png" }] },
          });
      },
      async (base, seen) => {
        const result = await runBlock(poll, base, { TASK_ID: "sr_test1" });
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /state: queued review_pending/);
        const final = JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))) as {
          state: string;
          settled: boolean;
        };
        assert.equal(final.state, "succeeded");
        assert.equal(final.settled, true);
        assert.equal(seen.length, 2);
        assert.ok(
          seen.every((request) => request.method === "GET" && request.url === "/v1/tasks/sr_test1"),
        );
      },
    );
    // A 404 is not retried.
    await withStub(
      (_seen, response) =>
        json(response, 404, {
          error: {
            message: "task not found",
            type: "invalid_request_error",
            code: "not_found",
            param: null,
          },
        }),
      async (base, seen) => {
        const result = await runBlock(poll, base, { TASK_ID: "sr_missing" });
        assert.equal(result.code, 1);
        assert.match(result.stderr, /not_found/);
        assert.equal(seen.length, 1);
      },
    );
    // 429 Retry-After and X-SparkRay-Poll-After-Ms are honored without nested retry amplification.
    let rateCalls = 0;
    await withStub(
      (_seen, response) => {
        rateCalls += 1;
        if (rateCalls === 1) {
          response.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "1",
          });
          response.end(JSON.stringify({ error: { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" } }));
          return;
        }
        if (rateCalls === 2) {
          response.writeHead(200, {
            "Content-Type": "application/json",
            "X-SparkRay-Poll-After-Ms": "500",
          });
          response.end(JSON.stringify({
            taskId: "sr_hint1",
            model: MODEL,
            state: "running",
            cost: "0.05",
            settled: false,
            contentState: "present",
          }));
          return;
        }
        json(response, 200, {
          taskId: "sr_hint1",
          model: MODEL,
          state: "succeeded",
          cost: "0.05",
          settled: true,
          contentState: "present",
        });
      },
      async (base, seen) => {
        const started = Date.now();
        const result = await runBlock(poll, base, { TASK_ID: "sr_hint1" });
        const elapsedMs = Date.now() - started;
        assert.equal(result.code, 0, result.stderr);
        assert.equal(seen.length, 3);
        assert.ok(elapsedMs >= 1_400, `expected >= 1.4s honoring Retry-After (1s) + Poll-After (0.5s), got ${elapsedMs}ms`);
      },
    );
    // HTTP-date Retry-After preserves colons in HH:MM:SS and is honored without truncation.
    let dateCalls = 0;
    await withStub(
      (_seen, response) => {
        dateCalls += 1;
        if (dateCalls === 1) {
          // 4s future HTTP-date exceeds max first-poll jitter (2.5s), proving colons in HH:MM:SS were parsed intact.
          const retryAt = new Date(Date.now() + 4_000).toUTCString();
          response.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": retryAt,
          });
          response.end(JSON.stringify({ error: { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" } }));
          return;
        }
        json(response, 200, {
          taskId: "sr_date1",
          model: MODEL,
          state: "succeeded",
          cost: "0.05",
          settled: true,
          contentState: "present",
        });
      },
      async (base, seen) => {
        const started = Date.now();
        const result = await runBlock(poll, base, { TASK_ID: "sr_date1" });
        const elapsedMs = Date.now() - started;
        assert.equal(result.code, 0, result.stderr);
        assert.equal(seen.length, 2);
        assert.ok(elapsedMs >= 2_900, `expected >= 2.9s proving HTTP-date Retry-After (~4s) beat 2.5s max poll jitter, got ${elapsedMs}ms`);
      },
    );
  },
);

void test("polling docs specify progressive 15-20s backoff, jitter, Retry-After and X-SparkRay-Poll-After-Ms", async () => {
  const skill = await read("skills/sparkray/SKILL.md");
  const workflows = await read("skills/sparkray/references/api-workflows.md");
  for (const term of ["15–20 s", "jitter", "Retry-After", "X-SparkRay-Poll-After-Ms"]) {
    assert.ok(skill.includes(term), `SKILL.md misses ${term}`);
    assert.ok(workflows.includes(term), `api-workflows.md misses ${term}`);
  }
});

void test("the webhook verifier in safety.md accepts valid signatures and rejects the rest", async () => {
  const blocks = (await allBlocks(["skills/sparkray/references/safety.md"])).filter(
    (block) => block.lang === "js",
  );
  assert.equal(blocks.length, 1);
  const directory = await mkdtemp(path.join(tmpdir(), "sparkray-webhook-"));
  try {
    const module = path.join(directory, "verify.mjs");
    await writeFile(module, (blocks[0] as Block).code, "utf8");
    const { verifySparkRayWebhook } = (await import(pathToFileURL(module).href)) as {
      verifySparkRayWebhook: (
        body: Buffer,
        headers: Record<string, string>,
        secret: string,
        tolerance?: number,
      ) => boolean;
    };
    const secret = "whsec_test_0000";
    const body = Buffer.from('{"event":"task.succeeded","taskId":"sr_test1","state":"succeeded"}');
    const now = String(Math.floor(Date.now() / 1000));
    const sign = (value: string, ts = now, payload = body) =>
      `v1=${createHmac("sha256", value).update(`${ts}.`).update(payload).digest("hex")}`;

    assert.equal(
      verifySparkRayWebhook(
        body,
        { "x-sparkray-timestamp": now, "x-sparkray-signature": sign(secret) },
        secret,
      ),
      true,
    );
    // During a rotation either header may carry the current secret's signature.
    assert.equal(
      verifySparkRayWebhook(
        body,
        {
          "x-sparkray-timestamp": now,
          "x-sparkray-signature": sign("old"),
          "x-sparkray-previous-signature": sign(secret),
        },
        secret,
      ),
      true,
    );
    assert.equal(
      verifySparkRayWebhook(
        Buffer.from(`${body.toString()} `),
        { "x-sparkray-timestamp": now, "x-sparkray-signature": sign(secret) },
        secret,
      ),
      false,
    );
    assert.equal(
      verifySparkRayWebhook(
        body,
        { "x-sparkray-timestamp": now, "x-sparkray-signature": sign("wrong") },
        secret,
      ),
      false,
    );
    const stale = String(Number(now) - 301);
    assert.equal(
      verifySparkRayWebhook(
        body,
        { "x-sparkray-timestamp": stale, "x-sparkray-signature": sign(secret, stale) },
        secret,
      ),
      false,
    );
    assert.equal(
      verifySparkRayWebhook(
        body,
        { "x-sparkray-timestamp": now, "x-sparkray-signature": sign(secret).slice(3) },
        secret,
      ),
      false,
    );
    assert.equal(
      verifySparkRayWebhook(body, { "x-sparkray-signature": sign(secret) }, secret),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("agents/openai.yaml uses only the documented interface and policy keys", async () => {
  const yaml = await read("skills/sparkray/agents/openai.yaml");
  const keys = [...yaml.matchAll(/^( *)([A-Za-z_]+):/gm)].map((match) => `${match[1]}${match[2]}`);
  assert.deepEqual(keys, [
    "interface",
    "  display_name",
    "  short_description",
    "  default_prompt",
    "policy",
    "  allow_implicit_invocation",
  ]);
  assert.match(yaml, /display_name: "SparkRay"/);
  assert.match(yaml, /\$sparkray/);
  assert.match(yaml, /Do not create a paid task until I approve/);
  assert.match(yaml, /allow_implicit_invocation: true/);
});
