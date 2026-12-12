/**
 * The `speechrevolutions` command, run as a real process against the API mock.
 *
 * cli.test.mjs stubs the client; this runs the built bin (dist/esm/bin.js) with real argv, env,
 * stdout/stderr and exit codes, over a real socket to the python-sdk mock — the same reference
 * server the functional suite uses. Skipped when the mock is not found
 * (SR_MOCK_API=/path/to/python-sdk/tests/mock_api.py).
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../dist/esm/bin.js");
const MOCK = process.env.SR_MOCK_API ?? path.resolve(HERE, "../../python-sdk/tests/mock_api.py");
const PYTHON = process.env.SR_PYTHON ?? "python3";
const AVAILABLE = existsSync(MOCK);

async function startMock(extra = []) {
  const port = 8000 + Math.floor(Math.random() * 20000);
  const proc = spawn(PYTHON, [MOCK, "--port", String(port), "--api-key", "test-key", "--progress-steps", "2", ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`mock exited ${proc.exitCode}`);
    try {
      await fetch(`${base}/api/v1/jobs`, { headers: { "X-API-Key": "test-key" } });
      return { base, proc };
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  proc.kill();
  throw new Error("mock never came up");
}

/** Runs the bin; resolves to { code, out, err }. `env` replaces the API variables. */
function run(args, env = {}, cwd = undefined) {
  return new Promise((resolve, reject) => {
    const base = { ...process.env };
    delete base.SPEECHREVOLUTIONS_API_KEY;
    delete base.SPEECHREVOLUTIONS_BASE_URL;
    const proc = spawn(process.execPath, [BIN, ...args], { env: { ...base, ...env }, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("cli as a process (real server)", { skip: AVAILABLE ? false : `mock not found at ${MOCK}` }, () => {
  let mock;
  let dir;
  let audio;
  let env;

  before(async () => {
    mock = await startMock();
    dir = mkdtempSync(path.join(tmpdir(), "sr-cli-"));
    audio = path.join(dir, "clip.mp3");
    writeFileSync(audio, new Uint8Array(4096).fill(7));
    env = { SPEECHREVOLUTIONS_API_KEY: "test-key", SPEECHREVOLUTIONS_BASE_URL: mock.base };
  });
  after(() => {
    mock?.proc.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("--help, --version and no command exit 0 without a key", async () => {
    for (const args of [["--help"], ["-h"], []]) {
      const r = await run(args);
      assert.equal(r.code, 0, args.join(" "));
      assert.match(r.out, /Usage:/);
    }
    const v = await run(["--version"]);
    assert.equal(v.code, 0);
    const pkg = JSON.parse(readFileSync(path.resolve(HERE, "../package.json"), "utf8"));
    assert.equal(v.out.trim(), pkg.version);
  });

  test("usage mistakes exit 2 on stderr with nothing on stdout", async () => {
    for (const args of [
      ["transcribe"],
      ["transcribe", audio, "-f", "wav"],
      ["transcribe", audio, "-f", "docx"],
      ["jobs"],
      ["jobs", "get"],
      ["jobs", "frob", "x"],
      ["jobs", "list", "--limit", "0"],
      ["jobs", "list", "--limit", "abc"],
      ["frob"],
      ["--bogus"],
    ]) {
      const r = await run(args, env);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.out, "", args.join(" "));
      assert.match(r.err, /speechrevolutions --help/, args.join(" "));
    }
  });

  test("transcribe a file prints the text", async () => {
    const r = await run(["transcribe", audio], env);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.trim().length > 0);
    assert.doesNotMatch(r.out, /^\{/);
  });

  test("every text format prints what the API returned", async () => {
    const srt = await run(["transcribe", audio, "-f", "srt"], env);
    assert.equal(srt.code, 0, srt.err);
    assert.match(srt.out, /^1\r?\n\d\d:\d\d:\d\d,\d{3} --> /);

    const vtt = await run(["transcribe", audio, "-f", "vtt"], env);
    assert.equal(vtt.code, 0, vtt.err);
    assert.match(vtt.out, /^WEBVTT/);

    const json = await run(["transcribe", audio, "-f", "json"], env);
    assert.equal(json.code, 0, json.err);
    const doc = JSON.parse(json.out);
    assert.ok(Array.isArray(doc.words) || typeof doc.text === "string");
  });

  test("-o writes the file, binary formats included", async () => {
    for (const f of ["txt", "srt", "vtt", "json", "docx", "pdf"]) {
      const file = path.join(dir, `out.${f}`);
      const r = await run(["transcribe", audio, "-f", f, "-o", file], env);
      assert.equal(r.code, 0, `${f}: ${r.err}`);
      assert.match(r.out, new RegExp(`^Wrote ${file.replace(/[.\\/]/g, "\\$&")} \\(job `));
      assert.ok(readFileSync(file).length > 0, f);
    }
  });

  test("--json transcribe prints the job id and the transcript", async () => {
    const r = await run(["transcribe", audio, "--json", "-s", "-l", "en", "--vocab", "Zephyr,Acme", "--summarize"], env);
    assert.equal(r.code, 0, r.err);
    const doc = JSON.parse(r.out);
    assert.equal(typeof doc.job_id, "string");
    assert.equal(typeof doc.text, "string");
  });

  test("--no-wait, then jobs get and jobs transcript finish the job", async () => {
    const sub = await run(["transcribe", audio, "--no-wait"], env);
    assert.equal(sub.code, 0, sub.err);
    const jobId = sub.out.trim();
    assert.match(jobId, /^\S+$/);

    // The mock finishes after a couple of polls
    let status;
    for (let i = 0; i < 20; i++) {
      const g = await run(["jobs", "get", jobId, "--json"], env);
      assert.equal(g.code, 0, g.err);
      status = JSON.parse(g.out);
      assert.equal(status.job_id, jobId);
      if (status.status === "completed") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(status.status, "completed");

    const human = await run(["jobs", "get", jobId], env);
    assert.equal(human.out.trim(), `${jobId}  completed`);

    const t = await run(["jobs", "transcript", jobId], env);
    assert.equal(t.code, 0, t.err);
    assert.ok(t.out.trim().length > 0);

    const tj = await run(["jobs", "transcript", jobId, "--json"], env);
    assert.equal(tj.code, 0, tj.err);
    assert.equal(JSON.parse(tj.out).job_id, jobId);

    const file = path.join(dir, "t.txt");
    const to = await run(["jobs", "transcript", jobId, "-o", file], env);
    assert.equal(to.code, 0, to.err);
    assert.ok(readFileSync(file, "utf8").trim().length > 0);
  });

  test("jobs transcript prints each job in the format it was submitted with", async () => {
    const finished = async (format) => {
      const sub = await run(["transcribe", audio, "--no-wait", "-f", format], env);
      assert.equal(sub.code, 0, sub.err);
      const jobId = sub.out.trim();
      for (let i = 0; i < 20; i++) {
        const g = await run(["jobs", "get", jobId], env);
        if (g.out.includes("completed")) return jobId;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`${format} job never completed`);
    };

    const srt = await run(["jobs", "transcript", await finished("srt")], env);
    assert.equal(srt.code, 0, srt.err);
    assert.match(srt.out, /^1\r?\n\d\d:\d\d:\d\d,\d{3} --> /);

    const json = await run(["jobs", "transcript", await finished("json")], env);
    assert.equal(json.code, 0, json.err);
    assert.ok(json.out.trim().length > 0);
    assert.doesNotMatch(json.out, /^\{/);

    const docxId = await finished("docx");
    const docx = await run(["jobs", "transcript", docxId], env);
    assert.equal(docx.code, 2);
    assert.equal(docx.out, "");
    assert.match(docx.err, /add -o FILE/);
    const file = path.join(dir, "j.docx");
    const saved = await run(["jobs", "transcript", docxId, "-o", file], env);
    assert.equal(saved.code, 0, saved.err);
    assert.equal(readFileSync(file).subarray(0, 2).toString(), "PK");
  });

  test("jobs list shows submitted jobs; --json has the same ids", async () => {
    const r = await run(["jobs", "list", "--limit", "5"], env);
    assert.equal(r.code, 0, r.err);
    const ids = r.out.trim().split("\n").map((l) => l.split(/\s+/)[0]);
    assert.ok(ids.length >= 1 && ids.length <= 5);

    const j = await run(["jobs", "list", "--limit", "5", "--json"], env);
    assert.equal(j.code, 0, j.err);
    assert.deepEqual(JSON.parse(j.out).jobs.map((x) => x.job_id), ids);
  });

  test("jobs cancel succeeds", async () => {
    const sub = await run(["transcribe", audio, "--no-wait"], env);
    const jobId = sub.out.trim();
    const r = await run(["jobs", "cancel", jobId, "--json"], env);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { job_id: jobId, cancelled: true });
  });

  test("a wrong key exits 1 with the API's message; --json puts it on stdout", async () => {
    const bad = { ...env, SPEECHREVOLUTIONS_API_KEY: "wrong" };
    const r = await run(["jobs", "list"], bad);
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    assert.match(r.err, /^Error: /);

    const j = await run(["jobs", "list", "--json"], bad);
    assert.equal(j.code, 1);
    assert.equal(typeof JSON.parse(j.out).error, "string");
  });

  test("no key at all exits 1 and says how to set one", async () => {
    const r = await run(["jobs", "list"], { SPEECHREVOLUTIONS_BASE_URL: mock.base });
    assert.equal(r.code, 1);
    assert.match(r.err, /SPEECHREVOLUTIONS_API_KEY/);
  });

  test("a missing file exits 1", async () => {
    const r = await run(["transcribe", path.join(dir, "nope.mp3")], env);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Error: /);
  });
});

describe("cli as a process: failed jobs", { skip: AVAILABLE ? false : `mock not found at ${MOCK}` }, () => {
  let mock;
  let dir;
  before(async () => {
    mock = await startMock(["--fail-at", "gpu_timestamps"]);
    dir = mkdtempSync(path.join(tmpdir(), "sr-cli-"));
  });
  after(() => {
    mock?.proc.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("a job that fails exits 1, and jobs get says where", async () => {
    const audio = path.join(dir, "clip.mp3");
    writeFileSync(audio, new Uint8Array(4096).fill(7));
    const env = { SPEECHREVOLUTIONS_API_KEY: "test-key", SPEECHREVOLUTIONS_BASE_URL: mock.base };

    const r = await run(["transcribe", audio], env);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Error: /);

    const sub = await run(["transcribe", audio, "--no-wait"], env);
    const jobId = sub.out.trim();
    let g;
    for (let i = 0; i < 20; i++) {
      g = await run(["jobs", "get", jobId], env);
      if (g.out.includes("failed")) break;
      await new Promise((res) => setTimeout(res, 200));
    }
    assert.equal(g.code, 1);
    assert.match(g.out, /failed \(gpu_timestamps/);
  });
});

describe("cli mcp", () => {
  test("starts an MCP server on stdio that answers initialize", async () => {
    const proc = spawn(process.execPath, [BIN, "mcp"], {
      env: { ...process.env, SPEECHREVOLUTIONS_API_KEY: "stt_test_example" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    const got = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no initialize reply; got ${out}`)), 15000);
      proc.stdout.on("data", (d) => {
        out += d;
        const line = out.split("\n").find((l) => l.includes('"id":1'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
    });
    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "0" } },
      }) + "\n",
    );
    try {
      const reply = await got;
      assert.equal(reply.result.serverInfo.name.length > 0, true);
      assert.ok(reply.result.capabilities.tools);
    } finally {
      proc.kill();
    }
  });
});
