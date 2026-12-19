import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  createSandbox,
  initSummariesDb,
  isolatedSubprocessEnv,
  modelCatalogRpcResponse,
  projectRpcResponses,
  runAgentapi,
  type Sandbox,
  startMockLanguageServer,
  writeHubFile,
  writeMockAgentapi,
  writeMockNpm,
} from "../helpers/sandbox";

const cliBin = join(process.cwd(), "dist", "index.js");
const execFileAsync = promisify(execFile);

let instance: Sandbox;
let conversationId: string;
const servers: Array<{ close(): Promise<void> }> = [];

async function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync("node", [cliBin, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...isolatedSubprocessEnv(), ...instance.env, ...env },
    });
    return {
      status: 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message: string };
    if (typeof failure.code === "number") {
      return { status: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
    throw new Error(failure.message, { cause: error });
  }
}

beforeAll(() => {
  instance = createSandbox("ag-cli-e2e-readonly");
  initSummariesDb(instance);
  writeMockAgentapi(instance);
  const created = runAgentapi(instance, ["new-conversation", "--title", "e2e job", "verify flows"]);
  expect(created.status).toBe(0);
  conversationId = (JSON.parse(created.stdout) as { conversationId: string }).conversationId;
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

afterAll(() => {
  instance.cleanup();
});

describe("read-only e2e against dist/index.js", () => {
  it("prints usage with exit 0 for --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage");
  });

  it("reports daemon health in status --json", async () => {
    const mock = await startMockLanguageServer({
      responses: {
        ...projectRpcResponses([
          { id: "proj-e2e", name: "e2e-proj", folderUris: ["file:///tmp/e2e-proj"] },
        ]),
        ...modelCatalogRpcResponse([
          {
            modelId: "gemini-4-neon-high",
            label: "Gemini 4 Neon (High)",
            remainingFraction: 0.95,
            resetTime: "2026-12-05T05:00:00Z",
          },
        ]),
      },
    });
    servers.push(mock);
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: mock.port,
      httpsPort: mock.port,
      lsVersion: "e2e",
      csrfToken: mock.csrfToken,
    });

    const result = await runCli(["status", "--json"]);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { daemon: { healthy: boolean; pid: number } };
    expect(payload.daemon.healthy).toBe(true);
    expect(payload.daemon.pid).toBe(process.pid);

    const projects = await runCli(["projects", "--json"]);
    expect(projects.status).toBe(0);
    expect(JSON.parse(projects.stdout)).toEqual([
      { id: "proj-e2e", name: "e2e-proj", folderUris: ["file:///tmp/e2e-proj"] },
    ]);

    const models = await runCli(["models", "--json"]);
    expect(models.status).toBe(0);
    expect(JSON.parse(models.stdout)).toEqual([
      {
        id: "gemini-4-neon-high",
        label: "Gemini 4 Neon (High)",
        remainingFraction: 0.95,
        resetTime: "2026-12-05T05:00:00Z",
      },
    ]);
  });

  it("lists the conversation with derived status done", async () => {
    const result = await runCli(["ls", "--json"]);
    expect(result.status).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{
      conversationId: string;
      status: string;
      title: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      conversationId,
      status: "done",
      title: "e2e job",
    });
  });

  it("gets a conversation by uuid prefix", async () => {
    const result = await runCli(["get", conversationId.slice(0, 8), "--json"]);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { conversationId: string; status: string };
    expect(payload.conversationId).toBe(conversationId);
    expect(payload.status).toBe("done");
  });

  it("reads the pure reply body when piped", async () => {
    const result = await runCli(["read", conversationId]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("Mock reply for: verify flows\n");
  });

  it("defaults read to the caller conversation from the environment", async () => {
    const result = await runCli(["read"], { ANTIGRAVITY_CONVERSATION_ID: conversationId });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("Mock reply for: verify flows\n");
  });

  it("prints json errors to stderr with exit 1 for unknown targets", async () => {
    const result = await runCli(["get", "c99"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { kind: "not_found" } });
  });

  it("exits 2 for missing targets without a caller", async () => {
    const result = await runCli(["get"]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { kind: "invalid_usage" } });
  });

  it("exits 2 for unknown commands", async () => {
    const result = await runCli(["warp"]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { kind: "invalid_usage" } });
  });

  it("supports ls --limit and exits cleanly on broken stdout pipe (EPIPE)", async () => {
    const limited = await runCli(["ls", "--limit", "1", "--json"]);
    expect(limited.status).toBe(0);
    expect(JSON.parse(limited.stdout)).toHaveLength(1);

    const exit = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn("node", [cliBin, "schema"], {
        env: { ...process.env, ...isolatedSubprocessEnv(), ...instance.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(exit.code).toBe(0);
    expect(exit.stderr).not.toContain("EPIPE");
  });

  it("prints version and runs update --check against dist/index.js", async () => {
    const ver = await runCli(["--version"]);
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const mockNpm = writeMockNpm(instance, { latestVersion: "9.9.9" });
    const check = await runCli(["update", "--check", "--json"], { AG_CLI_NPM_BIN: mockNpm });
    expect(check.status).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({
      package: "@nocoo/ag",
      latestVersion: "9.9.9",
      updateAvailable: true,
      updated: false,
    });
  });
});
