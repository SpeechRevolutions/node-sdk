/**
 * The `speechrevolutions` command line: transcribe a file or URL, and look after jobs.
 *
 * Every command reads SPEECHREVOLUTIONS_API_KEY (and SPEECHREVOLUTIONS_BASE_URL) from the
 * environment, like the SDK. `--sandbox` points at the test API with its public key, so an agent
 * can try every command before it has an account. `--json` prints machine-readable output.
 * Exit codes: 0 done, 1 the API or the job failed, 2 the command line was wrong.
 */

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { SpeechRevolutions } from "./client.js";
import type { OutputType, TranscribeOptions } from "./types.js";
import type { Summary } from "./transcript.js";
import { VERSION } from "./version.js";

export const SANDBOX_URL = "https://test-api.speechrevolutions.com";
export const SANDBOX_KEY = "stt_test_example";

const FORMATS: OutputType[] = ["txt", "json", "srt", "vtt", "docx", "pdf"];
const BINARY: OutputType[] = ["docx", "pdf"];

export const USAGE = `speechrevolutions ${VERSION}: speech-to-text from the command line

Usage:
  speechrevolutions transcribe <file-or-url> [options]   Transcribe and print the result
  speechrevolutions jobs list [--limit N]                Your most recent jobs
  speechrevolutions jobs get <job-id>                    A job's status
  speechrevolutions jobs transcript <job-id> [-o FILE]   A finished job's transcript
  speechrevolutions jobs cancel <job-id>                 Stop a running job
  speechrevolutions jobs delete <job-id>                 Delete a job's transcripts now
  speechrevolutions mcp                                  Start the MCP server on stdio

Transcribe options:
  -f, --format FORMAT     txt (default), json, srt, vtt, docx, pdf
  -o, --output FILE       Write to FILE instead of printing (needed for docx and pdf)
  -s, --speakers          Speaker labels (+$0.02 per audio hour)
  -l, --language CODE     Pin the language (ISO 639-1, e.g. en); default: detect
      --vocab TERMS       Comma-separated names and terms to get right
      --summarize         Add a summary (+$0.02 per audio hour)
      --no-wait           Submit and print the job id without waiting

Everywhere:
      --json              Machine-readable output
      --sandbox           Use the sandbox (test mode): no account, example transcripts
  -h, --help              This help
  -v, --version           The version

Set SPEECHREVOLUTIONS_API_KEY to your key (https://console.speechrevolutions.com/api-keys).
Docs: https://docs.speechrevolutions.com
`;

/** Where the CLI writes. Swapped out in tests. */
export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  progress: boolean;
  client?: (opts: { apiKey?: string; baseUrl?: string }) => SpeechRevolutions;
}

class UsageError extends Error {}

const defaultIO = (): CliIO => ({
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  progress: Boolean(process.stderr.isTTY),
});

/** Runs one command; resolves to the exit code. */
export async function runCli(argv: string[], io: CliIO = defaultIO()): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", short: "f" },
        output: { type: "string", short: "o" },
        speakers: { type: "boolean", short: "s" },
        language: { type: "string", short: "l" },
        vocab: { type: "string" },
        summarize: { type: "boolean" },
        "no-wait": { type: "boolean" },
        limit: { type: "string" },
        json: { type: "boolean" },
        sandbox: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    io.err(`${(error as Error).message}\n\nRun speechrevolutions --help for usage.\n`);
    return 2;
  }
  const { values: v, positionals: [command, ...rest] } = parsed;

  if (v.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }
  if (v.help || command === undefined) {
    io.out(USAGE);
    return 0;
  }

  // The sandbox takes its public key unless one is set for it explicitly
  const make = io.client ?? ((o) => new SpeechRevolutions(o));
  const client = () =>
    v.sandbox
      ? make({
          baseUrl: SANDBOX_URL,
          apiKey: process.env.SPEECHREVOLUTIONS_API_KEY?.startsWith("stt_test_")
            ? process.env.SPEECHREVOLUTIONS_API_KEY
            : SANDBOX_KEY,
        })
      : make({});
  const print = (human: string, data: unknown) =>
    io.out(v.json ? `${JSON.stringify(data, null, 2)}\n` : human.endsWith("\n") ? human : `${human}\n`);

  try {
    switch (command) {
      case "transcribe":
        return await transcribe(client, rest, v, io, print);
      case "jobs":
        return await jobs(client, rest, v, io, print);
      case "mcp": {
        const { runMcpServer } = await import("./mcp/server.js");
        await runMcpServer();
        // It reports a missing key itself and sets the exit code; keep that
        return typeof process.exitCode === "number" ? process.exitCode : 0;
      }
      default:
        throw new UsageError(`Unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\nRun speechrevolutions --help for usage.\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (v.json) io.out(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else io.err(`Error: ${message}\n`);
    return 1;
  }
}

type Values = Record<string, string | boolean | undefined>;
type Print = (human: string, data: unknown) => void;

function formatOf(v: Values): OutputType {
  const format = (v.format as string | undefined) ?? "txt";
  if (!FORMATS.includes(format as OutputType)) {
    throw new UsageError(`--format must be one of ${FORMATS.join(", ")}`);
  }
  return format as OutputType;
}

/** The summary (text and key points) above the transcript. */
function summaryAndText(summary: Summary | undefined, text: string): string {
  if (!summary) return text;
  const bullets = summary.bullets.map((b) => `- ${b}`).join("\n");
  return `Summary\n${summary.text}\n${bullets ? `\n${bullets}\n` : ""}\nTranscript\n${text}`;
}

/** A docx (zip) or pdf: not something to print to a terminal. */
function isBinaryDocument(content: Uint8Array): boolean {
  const head = String.fromCharCode(...content.subarray(0, 4));
  return head.startsWith("PK") || head === "%PDF";
}

// The client is made only after the arguments check out, so a usage mistake isn't reported as a missing key
type MakeClient = () => SpeechRevolutions;

async function transcribe(
  makeClient: MakeClient,
  args: string[],
  v: Values,
  io: CliIO,
  print: Print,
): Promise<number> {
  const [source] = args;
  if (!source) throw new UsageError("transcribe needs a file path or an http(s) URL");
  const format = formatOf(v);
  if (BINARY.includes(format) && !v.output && !v["no-wait"]) {
    throw new UsageError(`--format ${format} is a binary file: add -o FILE`);
  }

  // Plain text has no room for the summary, so a summarised txt job is fetched as JSON and rendered here
  const withSummary = Boolean(v.summarize) && format === "txt";
  const options: TranscribeOptions = {
    outputType: withSummary ? "json" : format,
    speakerLabels: Boolean(v.speakers),
    language: v.language as string | undefined,
    customVocabulary: v.vocab
      ? String(v.vocab).split(",").map((t) => t.trim()).filter(Boolean)
      : undefined,
    summarize: Boolean(v.summarize) || undefined,
    progress: io.progress && !v.json,
  };

  const client = makeClient();
  if (v["no-wait"]) {
    const jobId = await client.submit(source, options);
    print(jobId, { job_id: jobId });
    return 0;
  }

  const t = await client.transcribe(source, options);
  const text = withSummary ? summaryAndText(t.summary, t.text) : t.text;
  if (v.output) {
    await writeFile(String(v.output), withSummary ? text : t.content);
    print(`Wrote ${v.output} (job ${t.jobId})`, { job_id: t.jobId, output: v.output });
  } else if (v.json) {
    // --json: the whole JSON transcript for -f json, else the job id, the text and any summary
    print(
      "",
      format === "json" && t.raw
        ? { job_id: t.jobId, ...t.raw }
        : { job_id: t.jobId, text: t.text, ...(t.summary ? { summary: t.summary } : {}) },
    );
  } else {
    const shown = format === "json" ? new TextDecoder().decode(t.content) : text;
    io.out(shown.endsWith("\n") ? shown : `${shown}\n`);
  }
  return 0;
}

async function jobs(
  makeClient: MakeClient,
  args: string[],
  v: Values,
  io: CliIO,
  print: Print,
): Promise<number> {
  const [action, jobId] = args;
  const needId = () => {
    if (!jobId) throw new UsageError(`jobs ${action} needs a job id`);
    return jobId;
  };
  if (!["list", "get", "transcript", "cancel", "delete"].includes(action ?? "")) {
    throw new UsageError(action ? `Unknown jobs command: ${action}` : "jobs needs list, get, transcript, cancel or delete");
  }
  if (action !== "list") needId();
  const client = makeClient();

  switch (action) {
    case "list": {
      const limit = v.limit === undefined ? 20 : Number(v.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive whole number");
      const page = await client.listJobs({ limit });
      const human = page.jobs.length
        ? page.jobs.map((j) => `${j.jobId}  ${j.createdAt}`).join("\n")
        : "No jobs yet.";
      print(human, { jobs: page.jobs.map((j) => ({ job_id: j.jobId, created_at: j.createdAt })), next_before: page.nextBefore });
      return 0;
    }
    case "get": {
      const s = await client.getJobStatus(needId());
      const detail = s.status === "failed" ? ` (${[s.failedStage, s.reason].filter(Boolean).join(": ")})` : "";
      print(`${s.jobId}  ${s.status}${detail}`, {
        job_id: s.jobId,
        status: s.status,
        download_url: s.downloadUrl,
        failed_stage: s.failedStage,
        reason: s.reason,
      });
      return s.status === "failed" ? 1 : 0;
    }
    case "transcript": {
      const t = await client.getTranscript(needId());
      if (v.output) {
        await writeFile(String(v.output), t.content);
        print(`Wrote ${v.output}`, { job_id: t.jobId, output: v.output });
        return 0;
      }
      // The file is in whatever format the job was submitted with: JSON, plain text, captions, or a document
      if (isBinaryDocument(t.content)) {
        throw new UsageError("This job's transcript is a docx or pdf file: add -o FILE");
      }
      const text = t.raw ? t.text : new TextDecoder().decode(t.content);
      if (v.json) {
        print("", t.raw ? { job_id: t.jobId, ...t.raw } : { job_id: t.jobId, text });
      } else {
        io.out(text.endsWith("\n") ? text : `${text}\n`);
      }
      return 0;
    }
    case "cancel":
      await client.cancelJob(needId());
      print(`Cancelled ${jobId}`, { job_id: jobId, cancelled: true });
      return 0;
    case "delete":
      await client.deleteJob(needId());
      print(`Deleted ${jobId}'s transcripts`, { job_id: jobId, deleted: true });
      return 0;
    default:
      throw new UsageError(action ? `Unknown jobs command: ${action}` : "jobs needs list, get, transcript, cancel or delete");
  }
}
