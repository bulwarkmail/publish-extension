import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const bundle = path.resolve(import.meta.dirname, "..", "dist", "index.js");

let server;
let baseUrl = "";
let mode = "ok";
let hits = [];

before(async () => {
  let oidcAttempt = 0;
  let pollAttempt = 0;
  server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith("/oidc")) {
      oidcAttempt++;
      if (mode === "oidc-403") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "forbidden" }));
        return;
      }
      if (mode === "retry-429" && oidcAttempt === 1) {
        res.writeHead(429, { "retry-after": "0" });
        res.end("slow down");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: "eyJ.fake.oidc" }));
      return;
    }
    if (req.method === "POST" && (req.url === "/api/v2/publish" || req.url === "/api/v2/publish/dry-run")) {
      pollAttempt = 0;
      const dryRun = req.url.endsWith("/dry-run");
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          id: "sub-1",
          slug: "demo",
          version: "1.0.0",
          status: mode === "failed-with-specials" ? "build_failed" : "queued",
          dryRun,
          error: mode === "failed-with-specials" ? "boom ```code``` 100%\nsecond line" : null,
          url: `${baseUrl}/dashboard/submissions/sub-1`,
          statusUrl: `${baseUrl}/api/v2/submissions/sub-1`,
          pollToken: "bwp_demo",
          source: { host: "github.com", repo: "a/b", ref: "v1.0.0", commit: "a".repeat(40), subpath: "" },
          checks: {
            webmail: null,
            scan: mode === "failed-with-specials"
              ? { findings: [{ severity: "block", rule: "r|1", message: "bad | pipe\nline2", file: "a|b.js", line: 3 }] }
              : null,
          },
        },
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v2/submissions/sub-1") {
      pollAttempt++;
      if (mode === "retry-429" && pollAttempt === 1) {
        res.writeHead(429, { "retry-after": "0" });
        res.end("rate limit");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          id: "sub-1",
          slug: "demo",
          version: "1.0.0",
          status: "awaiting_review",
          dryRun: false,
          error: null,
          url: `${baseUrl}/dashboard/submissions/sub-1`,
          statusUrl: `${baseUrl}/api/v2/submissions/sub-1`,
          source: { host: "github.com", repo: "a/b", ref: "v1.0.0", commit: "a".repeat(40), subpath: "" },
          checks: { webmail: { ok: true, errors: [], warnings: [], version: "1.0.0" }, scan: { findings: [] } },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function runAction(extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pubext-test-"));
  const outFile = path.join(tmp, "out");
  const sumFile = path.join(tmp, "summary");
  fs.writeFileSync(outFile, "");
  fs.writeFileSync(sumFile, "");
  const child = spawn(process.execPath, [bundle], {
    env: {
      PATH: process.env.PATH,
      "INPUT_DIRECTORY-URL": baseUrl,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${baseUrl}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-tok",
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: sumFile,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += String(d); });
  child.stderr.on("data", (d) => { stderr += String(d); });
  const status = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const output = fs.readFileSync(outFile, "utf8");
  const summary = fs.readFileSync(sumFile, "utf8");
  fs.rmSync(tmp, { recursive: true, force: true });
  return { status, stdout, stderr, output, summary };
}

describe("publish-extension dist bundle", () => {
  it("refuses invalid boolean dry-run input instead of publishing for real", async () => {
    hits = [];
    mode = "ok";
    const r = await runAction({ "INPUT_DRY-RUN": "yes" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Invalid value for "dry-run"/);
    assert.deepEqual(hits, []);
  });

  it("refuses an invalid directory-url input cleanly", async () => {
    hits = [];
    mode = "ok";
    const r = await runAction({ "INPUT_DIRECTORY-URL": "not-a-url" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Invalid directory URL/);
    assert.deepEqual(hits, []);
  });

  it("explains missing id-token: write permissions on OIDC 403", async () => {
    hits = [];
    mode = "oidc-403";
    const r = await runAction({ INPUT_WAIT: "false" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /permissions: id-token: write/);
  });

  it("retries transient 429 on OIDC and status polling", async () => {
    hits = [];
    mode = "retry-429";
    const r = await runAction({});
    assert.equal(r.status, 0);
    assert.match(r.output, /submission-id=sub-1/);
    assert.match(r.output, /status=awaiting_review/);
  });

  it("escapes triple backticks, table pipes, and percent signs in summary and ::error", async () => {
    hits = [];
    mode = "failed-with-specials";
    const r = await runAction({ INPUT_WAIT: "false" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /100%25/);
    assert.ok(r.summary.includes("````\nboom ```code``` 100%\nsecond line\n````"));
    assert.ok(r.summary.includes("bad \\| pipe line2"));
  });
});
