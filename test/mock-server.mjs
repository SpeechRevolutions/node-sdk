/**
 * Starts the python-sdk API mock for the functional suites.
 *
 * The OS picks a free port, and the mock counts as up only once it prints its own "listening" line,
 * which it does after the bind succeeds. Test files run in parallel; with a guessed port and an
 * HTTP probe, a mock that failed to bind could be mistaken for another file's mock on that port.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";

/** A port that was free a moment ago. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Spawns `python mock_api.py --port <free> <args>`; resolves to { base, proc, port } once it listens. */
export async function startMockApi(python, mockPath, args = []) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    const proc = spawn(python, [mockPath, "--port", String(port), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    const up = await new Promise((resolve) => {
      let out = "";
      const timer = setTimeout(() => resolve(false), 20000);
      proc.stdout.on("data", (d) => {
        out += d;
        if (out.includes(`127.0.0.1:${port}`)) {
          clearTimeout(timer);
          resolve(true);
        }
      });
      proc.on("exit", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (up) return { base: `http://127.0.0.1:${port}`, proc, port };
    proc.kill();
  }
  throw new Error("mock never came up");
}
