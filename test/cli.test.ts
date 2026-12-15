import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { serverInfo } from "../src/server-info.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
/** Node 22 before 22.18 strips types only with a flag; the bin keeps the bundle there. */
const stripsTypes = Boolean(process.features.typescript);

const { ARCHIVES_DIST: _inherited, ...env } = process.env;

/** Prints every module URL the child loaded to stderr as it exits. */
const recordLoads = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  const loaded = [];
  registerHooks({
    load(url, context, nextLoad) {
      loaded.push(url);
      return nextLoad(url, context);
    },
  });
  process.on("exit", () => process.stderr.write("\\nLOADED " + JSON.stringify(loaded) + "\\n"));
`)}`;

const initialize = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "archives-test", version: "1.0.0" },
  },
})}\n`;

/**
 * Tells where the server came from by the module URLs the child loaded.
 * @param base - Package root the bin sits in.
 * @param stderr - Child stderr ending with the `LOADED` line.
 * @returns {"bundle" | "source" | "unknown"} Which copy of `mcp` answered.
 */
function origin(base: string, stderr: string): "bundle" | "source" | "unknown" {
  const marker = stderr.lastIndexOf("\nLOADED ");
  const loaded: unknown = marker === -1 ? [] : JSON.parse(stderr.slice(marker + 8));
  const urls = Array.isArray(loaded) ? loaded.filter((url) => typeof url === "string") : [];
  const source = urls.includes(pathToFileURL(join(base, "src/mcp.ts")).href);
  const bundle = urls.includes(pathToFileURL(join(base, "dist/_chunks/mcp.mjs")).href);
  if (source && !bundle) return "source";
  if (bundle && !source) return "bundle";
  return "unknown";
}

/**
 * Runs `mcp` from a built bin, answers one initialize request and tells where the server came
 * from. stdin closes after the request, so the server exits on its own.
 * @param base - Package root the bin sits in.
 * @param options - Extra environment and Node flags for the child.
 * @param options.env - Environment on top of the inherited one.
 * @param options.flags - Node flags placed before the bin.
 * @returns {{ code: number | null, from: string, info: unknown, stderr: string }} The exit code,
 * where the server came from, the `serverInfo` of the reply and stderr.
 */
function serve(
  base: string,
  options: Readonly<{ env?: Readonly<Record<string, string>>; flags?: readonly string[] }> = {},
) {
  const { status, stderr, stdout } = spawnSync(
    process.execPath,
    [...(options.flags ?? []), "--import", recordLoads, join(base, "dist/cli.mjs"), "mcp"],
    { encoding: "utf8", env: { ...env, ...options.env }, input: initialize, timeout: 20_000 },
  );
  const [line = "{}"] = stdout.split("\n");
  const reply = JSON.parse(line) as { result?: { serverInfo?: unknown } };
  return { code: status, from: origin(base, stderr), info: reply.result?.serverInfo, stderr };
}

/**
 * A run that answered the initialize request.
 * @param from - Where the server has to come from.
 * @returns {{ code: number, from: string, info: object }} The fields `serve` has to match.
 */
function served(from: "bundle" | "source") {
  return { code: 0, from, info: serverInfo };
}

describe("src under plain Node", () => {
  it.skipIf(!stripsTypes)("imports every module without a loader", () => {
    const modules = globSync("src/**/*.ts", { cwd: root }).filter(
      (file) => file !== join("src", "cli.ts"),
    );
    const script = modules
      .map((file) => `await import(${JSON.stringify(pathToFileURL(join(root, file)).href)});`)
      .join("\n");
    const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      encoding: "utf8",
      env,
    });

    expect(modules.length).toBeGreaterThan(0);
    expect(stderr).toBe("");
    expect(status).toBe(0);
  });

  it.skipIf(!stripsTypes)("discovers config files without a dist build", () => {
    const checkout = mkdtempSync(join(tmpdir(), "archives-source-"));
    try {
      for (const entry of ["src", "package.json"]) {
        cpSync(join(root, entry), join(checkout, entry), { recursive: true });
      }
      symlinkSync(join(root, "node_modules"), join(checkout, "node_modules"), "dir");
      writeFileSync(
        join(checkout, "archives.config.ts"),
        "export default { performance: { timeout: 4321 } };\n",
      );
      const script = `
        const { getConfig } = await import(${JSON.stringify(pathToFileURL(join(checkout, "src/config.ts")).href)});
        process.stdout.write(String((await getConfig()).performance.timeout));
      `;
      const { status, stderr, stdout } = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        { cwd: checkout, encoding: "utf8", env },
      );

      expect(stderr).toBe("");
      expect({ status, stdout }).toEqual({ status: 0, stdout: "4321" });
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(join(root, "dist/cli.mjs")))("archives mcp from the built bin", () => {
  /** OMP rewrites a bare typebox import, so schemas take `Type` from @agntn/tools. */
  it("bundles typebox instead of importing it", () => {
    const importers = globSync("dist/**/*.{mjs,d.mts}", { cwd: root }).filter((file) =>
      /(?:from|import)\s*\(?\s*["']typebox(?:\/[^"']*)?["']/u.test(
        readFileSync(join(root, file), "utf8"),
      ),
    );

    expect(importers).toEqual([]);
  });

  it.skipIf(!stripsTypes)("serves the live source inside a checkout", () => {
    expect(serve(root)).toMatchObject(served("source"));
  });

  it("keeps the bundle under ARCHIVES_DIST=1", () => {
    expect(serve(root, { env: { ARCHIVES_DIST: "1" } })).toMatchObject(served("bundle"));
  });

  it("keeps the bundle on a Node that does not strip types", () => {
    const run = serve(root, { flags: ["--no-experimental-strip-types"] });

    expect(run).toMatchObject(served("bundle"));
  });

  it("keeps the bundle when the package sits under node_modules", () => {
    // Node refuses to strip types there, so a copy that ships `src` still takes the bundle.
    const cache = join(root, "node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    const nested = mkdtempSync(join(cache, "archives-cli-"));
    try {
      for (const entry of ["dist", "src", "package.json"]) {
        cpSync(join(root, entry), join(nested, entry), { recursive: true });
      }
      expect(serve(nested)).toMatchObject(served("bundle"));
    } finally {
      rmSync(nested, { recursive: true, force: true });
    }
  });

  it("keeps the bundle in a package that ships no src", () => {
    const packaged = mkdtempSync(join(tmpdir(), "archives-cli-"));
    try {
      for (const entry of ["dist", "extensions", "package.json"]) {
        cpSync(join(root, entry), join(packaged, entry), { recursive: true });
      }
      symlinkSync(join(root, "node_modules"), join(packaged, "node_modules"), "dir");
      expect(serve(packaged)).toMatchObject(served("bundle"));
    } finally {
      rmSync(packaged, { recursive: true, force: true });
    }
  });
});

/* Runs the built bin with no stdin; `input` feeds `mcp` its JSON-RPC lines. */
function bin(
  args: readonly string[],
  options: Readonly<{ cwd?: string; env?: Readonly<Record<string, string>>; input?: string }> = {},
) {
  return spawnSync(process.execPath, [join(root, "dist/cli.mjs"), ...args], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: { ...env, ...options.env },
    input: options.input ?? "",
    timeout: 20_000,
  });
}

describe.skipIf(!existsSync(join(root, "dist/cli.mjs")))("archives commands", () => {
  it("lists a command per tool, and mcp", () => {
    const { status, stdout } = bin(["--help"]);

    expect(status).toBe(0);
    for (const command of ["snapshots", "content", "diff", "providers", "mcp"]) {
      expect(stdout).toMatch(new RegExp(`^ {2}${command} `, "mu"));
    }
    expect(stdout).not.toMatch(/snapshots[-_]many/u);
  });

  it("takes a snapshot target as a plain word, not JSON", () => {
    const { status, stderr } = bin(["snapshots", "example.com", "--provider", "webcite"]);

    expect(stderr).toContain('0 snapshot(s) for "example.com"');
    expect(stderr).toContain("Unsupported: WebCite has no list-by-domain API.");
    expect(status).toBe(1);
  });

  it("takes the diff target and periods as words and refuses on one line", () => {
    const { status, stderr } = bin(["diff", "example.com", "2019", "2018"]);

    expect(stderr).toBe("before must name a period earlier than after\n");
    expect(status).toBe(1);
  });
});

describe.skipIf(!existsSync(join(root, "dist/cli.mjs")))("archives mcp config", () => {
  const call = [
    initialize,
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "archives_snapshots",
        arguments: { target: "example.com", provider: "webcite" },
      },
    })}\n`,
  ].join("");

  /* Serves one tool call from `browsed` and returns the roots whose config ran. */
  async function configRoots(dist: boolean, args: readonly string[] = ["mcp"]): Promise<string[]> {
    const sandbox = mkdtempSync(join(tmpdir(), "archives-mcp-"));
    const log = join(sandbox, "runs.log");
    try {
      for (const dir of ["home", "browsed"]) {
        mkdirSync(join(sandbox, dir));
        writeFileSync(
          join(sandbox, dir, "archives.config.ts"),
          `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${dir}\n`)});\nexport default {};\n`,
        );
      }
      const child = spawn(process.execPath, [join(root, "dist/cli.mjs"), ...args], {
        cwd: join(sandbox, "browsed"),
        env: { ...env, HOME: join(sandbox, "home"), ...(dist ? { ARCHIVES_DIST: "1" } : {}) },
        stdio: ["pipe", "pipe", "inherit"],
        timeout: 20_000,
      });
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      child.stdin.write(call);
      let answered = false;
      try {
        for await (const line of lines) {
          const reply = JSON.parse(line) as { id?: number };
          if (reply.id === 2) {
            answered = true;
            break;
          }
        }
        expect(answered).toBe(true);
      } finally {
        child.stdin.end();
        await closed;
      }
      expect(child.exitCode).toBe(0);
      return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }

  it("runs the home config from the bundle, never the client's cwd", async () => {
    expect(await configRoots(true)).toEqual(["home"]);
  });

  it.skipIf(!stripsTypes)("runs the home config from the source too", async () => {
    expect(await configRoots(false)).toEqual(["home"]);
  });

  it("runs the home config after an option terminator", async () => {
    expect(await configRoots(true, ["mcp", "--"])).toEqual(["home"]);
  });
});

describe.skipIf(!existsSync(join(root, "dist/cli.mjs")))(
  "archives mcp across protocol eras",
  () => {
    const tools = [
      "archives_snapshots",
      "archives_snapshots_many",
      "archives_content",
      "archives_diff",
      "archives_providers",
    ];
    const origins = [
      ...(stripsTypes ? [{ from: "source", extra: {} }] : []),
      { from: "bundle", extra: { ARCHIVES_DIST: "1" } },
    ];

    /* Connects a client that negotiates by `mode` to `archives mcp`, run under an empty home. */
    async function connect(
      mode: Readonly<VersionNegotiationMode>,
      extra: Readonly<Record<string, string>> = {},
    ): Promise<Client> {
      const home = mkdtempSync(join(tmpdir(), "archives-eras-"));
      onTestFinished(() => {
        rmSync(home, { recursive: true, force: true });
      });
      const client = new Client(
        { name: "archives-test", version: "1.0.0" },
        { versionNegotiation: { mode } },
      );
      onTestFinished(() => client.close());
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(root, "dist/cli.mjs"), "mcp"],
          env: { ...env, HOME: home, ...extra },
          stderr: "ignore",
        }),
      );
      return client;
    }

    it.each(origins)("lets a client pinned to 2026 listen, from the $from", async ({ extra }) => {
      const client = await connect({ pin: "2026-07-28" }, extra);
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      const subscription = await client.listen({ toolsListChanged: true });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(tools);
      await subscription.close();
    });

    it.each(origins)(
      "keeps a 2026 client on 2026 past a bare notification, from the $from",
      ({ extra }) => {
        const meta = {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        };
        const home = mkdtempSync(join(tmpdir(), "archives-eras-"));
        onTestFinished(() => {
          rmSync(home, { recursive: true, force: true });
        });
        const { status, stdout } = bin(["mcp"], {
          env: { HOME: home, ...extra },
          input: [
            { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
            { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
          ]
            .map((message) => `${JSON.stringify(message)}\n`)
            .join(""),
        });
        const replies = stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id?: number; result?: { resultType?: string } });

        expect(status).toBe(0);
        expect(replies.find((reply) => reply.id === 2)?.result?.resultType).toBe("complete");
      },
    );

    it("still opens a 2025 client with initialize", async () => {
      const client = await connect("legacy");
      expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/u);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(tools);
    });
  },
);

describe.skipIf(!existsSync(join(root, "dist/mcp.mjs")))("a host embedding the bundle", () => {
  const entry = (file: string): string => JSON.stringify(pathToFileURL(join(root, file)).href);
  const args = `{ target: "example.com", provider: "webcite" }`;
  const sdk = JSON.stringify(import.meta.resolve("@modelcontextprotocol/client"));

  /* Runs `body` as a host started in `browsed` and returns the roots whose config ran. */
  function configRoots(body: (pinned: string) => string): string[] {
    const sandbox = mkdtempSync(join(tmpdir(), "archives-host-"));
    try {
      for (const dir of ["home", "pinned", "browsed"]) {
        mkdirSync(join(sandbox, dir));
        writeFileSync(
          join(sandbox, dir, "archives.config.ts"),
          `(globalThis.configRuns ??= []).push(${JSON.stringify(dir)});\nexport default {};\n`,
        );
      }
      const host = `
        ${body(join(sandbox, "pinned"))}
        process.stdout.write(JSON.stringify(globalThis.configRuns ?? []));
      `;
      const { stdout, stderr, status } = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", host],
        {
          cwd: join(sandbox, "browsed"),
          env: { ...env, HOME: join(sandbox, "home") },
          encoding: "utf8",
        },
      );

      expect(stderr).toBe("");
      expect(status).toBe(0);
      const roots: unknown = JSON.parse(stdout);
      return Array.isArray(roots) ? roots.map(String) : [];
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }

  it("runs the config of the root it pinned, not of its cwd", () => {
    const roots = configRoots(
      (pinned) => `
        import { setConfigCwd } from ${entry("dist/index.mjs")};
        import { callTool } from ${entry("dist/mcp.mjs")};
        setConfigCwd(${JSON.stringify(pinned)});
        await callTool("archives_snapshots", ${args});
      `,
    );

    expect(roots).toEqual(["pinned"]);
  });

  it("runs the home config when the host pinned nothing", () => {
    const roots = configRoots(
      () => `
        import { Client, InMemoryTransport } from ${sdk};
        import { createMcpServer } from ${entry("dist/mcp.mjs")};
        const [near, far] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "host", version: "1.0.0" });
        await Promise.all([createMcpServer().connect(far), client.connect(near)]);
        await client.callTool({ name: "archives_snapshots", arguments: ${args} });
        await client.close();
      `,
    );

    expect(roots).toEqual(["home"]);
  });

  it("runs the home config for a bare callTool too", () => {
    const roots = configRoots(
      () => `
        import { callTool } from ${entry("dist/mcp.mjs")};
        await callTool("archives_snapshots", ${args});
      `,
    );

    expect(roots).toEqual(["home"]);
  });
});

describe.skipIf(!existsSync(join(root, "dist/config-discovery.browser.mjs")))(
  "config discovery by export condition",
  () => {
    /* Asks the built entry for its config next to an `archives.config.ts` and watches for c12. */
    function discover(flags: readonly string[]) {
      const sandbox = mkdtempSync(join(tmpdir(), "archives-discovery-"));
      try {
        writeFileSync(
          join(sandbox, "archives.config.ts"),
          "export default { performance: { timeout: 1234 } };\n",
        );
        const host = `
          import { getConfig } from ${JSON.stringify(pathToFileURL(join(root, "dist/index.mjs")).href)};
          process.stdout.write(String((await getConfig()).performance.timeout));
        `;
        const { status, stderr, stdout } = spawnSync(
          process.execPath,
          [...flags, "--import", recordLoads, "--input-type=module", "-e", host],
          { cwd: sandbox, encoding: "utf8", env },
        );
        const loaded: unknown = JSON.parse(stderr.slice(stderr.lastIndexOf("\nLOADED ") + 8));
        const urls = Array.isArray(loaded) ? loaded.map(String) : [];
        return {
          status,
          timeout: stdout,
          c12: urls.some((url) => url.includes("/node_modules/c12/")),
          browser: urls.includes(
            pathToFileURL(join(root, "dist/config-discovery.browser.mjs")).href,
          ),
        };
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    }

    it("reads the config file through c12 under plain Node", () => {
      expect(discover([])).toEqual({ status: 0, timeout: "1234", c12: true, browser: false });
    });

    it.each(["browser", "workerd"])("never loads c12 under the %s condition", (condition) => {
      expect(discover([`--conditions=${condition}`])).toEqual({
        status: 0,
        timeout: "10000",
        c12: false,
        browser: true,
      });
    });
  },
);
