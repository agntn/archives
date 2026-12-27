import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

const env = { ...process.env, NO_COLOR: "1", CI: "1" };
for (const key of ["HOST", "NUXT_HOST", "NITRO_HOST"]) delete env[key];

const windows = process.platform === "win32";
const server = spawn(process.execPath, ["node_modules/nuxt/bin/nuxt.mjs", "dev", "--port", "0"], {
  env,
  detached: !windows,
  stdio: ["ignore", "pipe", "inherit"],
});
await once(server, "spawn");
const closed = once(server, "close");

/** Nuxt can exit before its workerd, so signal the whole group. */
function signalGroup(signal) {
  try {
    process.kill(-server.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (windows) {
    if (server.exitCode === null && server.signalCode === null) {
      execFileSync(
        join(process.env.SystemRoot, "System32", "taskkill.exe"),
        ["/PID", String(server.pid), "/T", "/F"],
        { timeout: 5000 },
      );
    }
    return;
  }

  signalGroup("SIGTERM");
  const deadline = setTimeout(() => signalGroup("SIGKILL"), 5000);
  void closed.then(() => clearTimeout(deadline));
}

const timeout = setTimeout(stop, 120_000);
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

async function readyURL() {
  for await (const line of createInterface({ input: server.stdout })) {
    const url = line.match(/Ready .*?(http:\/\/localhost:\d+)/u)?.[1];
    if (url) return url;
  }
  throw new Error("Nuxt stopped before serving the docs");
}

try {
  const url = await readyURL().finally(() => clearTimeout(timeout));
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>[^<]*@agntn(?:\/|&#x2f;)archives/iu);
  console.log(`Docs served at ${url}`);
} finally {
  stop();
  await closed;
}
