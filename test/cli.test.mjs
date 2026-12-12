/**
 * The command line (src/cli.ts) with a stub client: argument handling, output, exit codes.
 * The sandbox run in the PR description covers it against the real test API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runCli } from "../dist/esm/cli.js";

function io(stub = {}) {
  const out = [];
  const err = [];
  const made = [];
  return {
    out,
    err,
    made,
    io: {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      progress: false,
      client: (opts) => {
        made.push(opts);
        return stub;
      },
    },
  };
}

test("help and version need no key", async () => {
  const h = io();
  assert.equal(await runCli(["--help"], h.io), 0);
  assert.match(h.out.join(""), /speechrevolutions transcribe/);
  const v = io();
  assert.equal(await runCli(["-v"], v.io), 0);
  assert.match(v.out.join(""), /^\d+\.\d+\.\d+/);
});

test("usage mistakes exit 2 before any client is made", async () => {
  for (const args of [["transcribe"], ["jobs"], ["jobs", "get"], ["jobs", "frob"], ["nope"], ["transcribe", "a.mp3", "-f", "pdf"], ["transcribe", "a.mp3", "-f", "wav"], ["--bogus"]]) {
    const r = io();
    assert.equal(await runCli(args, r.io), 2, args.join(" "));
    assert.equal(r.made.length, 0, args.join(" "));
  }
});

test("transcribe prints the text and passes the options", async () => {
  let seen;
  const r = io({
    transcribe: async (source, opts) => {
      seen = { source, opts };
      return { jobId: "j1", text: "hello world", content: new TextEncoder().encode("hello world"), raw: null };
    },
  });
  assert.equal(await runCli(["transcribe", "a.mp3", "-s", "-l", "en", "--vocab", "Zephyr, Acme"], r.io), 0);
  assert.equal(r.out.join(""), "hello world\n");
  assert.equal(seen.source, "a.mp3");
  assert.equal(seen.opts.outputType, "txt");
  assert.equal(seen.opts.speakerLabels, true);
  assert.equal(seen.opts.language, "en");
  assert.deepEqual(seen.opts.customVocabulary, ["Zephyr", "Acme"]);
});

test("--no-wait prints the job id; --json is machine-readable", async () => {
  const r = io({ submit: async () => "j2" });
  assert.equal(await runCli(["transcribe", "https://x/a.mp3", "--no-wait", "--json"], r.io), 0);
  assert.deepEqual(JSON.parse(r.out.join("")), { job_id: "j2" });
});

test("jobs get exits 1 for a failed job and says why", async () => {
  const r = io({ getJobStatus: async (id) => ({ jobId: id, status: "failed", failedStage: "preprocess", reason: "no audio" }) });
  assert.equal(await runCli(["jobs", "get", "j3"], r.io), 1);
  assert.equal(r.out.join(""), "j3  failed (preprocess: no audio)\n");
});

test("jobs list", async () => {
  const r = io({ listJobs: async ({ limit }) => ({ jobs: [{ jobId: "a", createdAt: "t" }].slice(0, limit), nextBefore: null }) });
  assert.equal(await runCli(["jobs", "list", "--limit", "1"], r.io), 0);
  assert.equal(r.out.join(""), "a  t\n");
});

test("an API error exits 1 with the message", async () => {
  const r = io({ cancelJob: async () => { throw new Error("Job not found"); } });
  assert.equal(await runCli(["jobs", "cancel", "j4"], r.io), 1);
  assert.equal(r.err.join(""), "Error: Job not found\n");
});

test("--sandbox uses the test API and its public key", async () => {
  const saved = process.env.SPEECHREVOLUTIONS_API_KEY;
  process.env.SPEECHREVOLUTIONS_API_KEY = "stt_live_secret";
  try {
    const r = io({ listJobs: async () => ({ jobs: [], nextBefore: null }) });
    assert.equal(await runCli(["jobs", "list", "--sandbox"], r.io), 0);
    assert.deepEqual(r.made[0], { baseUrl: "https://test-api.speechrevolutions.com", apiKey: "stt_test_example" });
  } finally {
    if (saved === undefined) delete process.env.SPEECHREVOLUTIONS_API_KEY;
    else process.env.SPEECHREVOLUTIONS_API_KEY = saved;
  }
});

test("--summarize on text output fetches JSON and prints the summary above the transcript", async () => {
  let seen;
  const r = io({
    transcribe: async (source, opts) => {
      seen = opts;
      return { jobId: "j5", text: "hello world", content: new Uint8Array(), raw: {}, summary: { text: "A greeting.", bullets: ["Says hello"] } };
    },
  });
  assert.equal(await runCli(["transcribe", "a.mp3", "--summarize"], r.io), 0);
  assert.equal(seen.outputType, "json");
  assert.equal(seen.summarize, true);
  assert.equal(r.out.join(""), "Summary\nA greeting.\n\n- Says hello\n\nTranscript\nhello world\n");

  const j = io({ transcribe: async () => ({ jobId: "j6", text: "hi", content: new Uint8Array(), raw: {}, summary: { text: "S", bullets: [] } }) });
  assert.equal(await runCli(["transcribe", "a.mp3", "--summarize", "--json"], j.io), 0);
  assert.deepEqual(JSON.parse(j.out.join("")), { job_id: "j6", text: "hi", summary: { text: "S", bullets: [] } });
});
