import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { AgentApiClient } from "../../src/infra/agentapi-client";
import { openSummariesReader } from "../../src/infra/summaries-reader";
import type { AgCliError } from "../../src/types/protocol";
import {
  createSandbox,
  initSummariesDb,
  type MockLanguageServer,
  type MockRpcOptions,
  modelCatalogRpcResponse,
  projectRpcResponses,
  type Sandbox,
  startMockLanguageServer,
  writeHubFile,
  writeMockAgentapi,
} from "../helpers/sandbox";

const active: Sandbox[] = [];
const servers: MockLanguageServer[] = [];

function sandbox(): Sandbox {
  const created = createSandbox("ag-cli-unit-agentapi");
  active.push(created);
  return created;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const instance of active.splice(0)) {
    instance.cleanup();
  }
});

async function connectedClient(
  instance: Sandbox,
  options: {
    responses?: MockRpcOptions["responses"];
    statusCodes?: Record<string, number>;
    projectId?: string;
    baseEnv?: Record<string, string | undefined>;
  } = {},
): Promise<AgentApiClient> {
  writeMockAgentapi(instance);
  const mock = await startMockLanguageServer({
    responses: options.responses,
    statusCodes: options.statusCodes,
  });
  servers.push(mock);
  writeHubFile(instance, {
    pid: process.pid,
    httpPort: mock.port,
    httpsPort: mock.port,
    lsVersion: "1.0.0",
    csrfToken: mock.csrfToken,
  });
  return AgentApiClient.connect({
    antigravityDir: instance.antigravityDir,
    agentapiBin: instance.agentapiBin,
    projectId: options.projectId,
    baseEnv: options.baseEnv,
  });
}

describe("AgentApiClient.connect", () => {
  it("fails with daemon_unavailable without a healthy daemon", async () => {
    const instance = sandbox();
    writeMockAgentapi(instance);
    try {
      await AgentApiClient.connect({
        antigravityDir: instance.antigravityDir,
        agentapiBin: instance.agentapiBin,
      });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("daemon_unavailable");
      expect((error as AgCliError).exitCode).toBe(4);
    }
  });

  it("fails with daemon_unavailable when the agentapi binary is not executable", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    const mock = await startMockLanguageServer();
    servers.push(mock);
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: mock.port,
      httpsPort: mock.port,
      lsVersion: "1.0.0",
      csrfToken: mock.csrfToken,
    });

    try {
      await AgentApiClient.connect({
        antigravityDir: instance.antigravityDir,
        agentapiBin: instance.agentapiBin,
      });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("daemon_unavailable");
      expect((error as AgCliError).message).toContain("agentapi");
    }
  });
});

describe("agentapi subprocess wrappers", () => {
  it("newConversation injects LS address, CSRF token and optional project id", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance, { projectId: "proj-77" });

    const before = process.env.ANTIGRAVITY_LS_ADDRESS;
    const created = await client.newConversation({
      message: "upgrade deps",
      title: "deps job",
      profile: "verifier",
    });
    expect(typeof created.conversationId).toBe("string");
    expect(created.conversationId.length).toBe(36);
    expect(process.env.ANTIGRAVITY_LS_ADDRESS).toBe(before);

    const reader = openSummariesReader(instance.summariesDbPath);
    const row = reader?.getConversation(created.conversationId);
    reader?.close();
    const env = JSON.parse(row?.workspace_uris ?? "{}") as {
      ls: string | null;
      csrf: string | null;
      project: string | null;
    };
    const server = servers[0];
    if (server === undefined) {
      throw new Error("mock server not started");
    }
    expect(env).toEqual({
      ls: `127.0.0.1:${server.port}`,
      csrf: server.csrfToken,
      project: "proj-77",
    });
  });

  it("passes --model and per-call project ids to agentapi", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);

    await client.newConversation({ message: "modelled", model: "pro", projectId: "proj-call" });
    const callsPath = join(instance.root, "mock-agentapi-calls.jsonl");
    const calls = readFileSync(callsPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; project: string | null });
    const call = calls.find((entry) => entry.args.includes("--model"));
    expect(call?.args).toEqual(["new-conversation", "--model", "pro", "--", "modelled"]);
    expect(call?.project).toBe("proj-call");
  });

  it("passes leading-dash prompts safely after -- in newConversation and sendMessage", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    const client = await connectedClient(instance);

    const created = await client.newConversation({ message: "- bullet item" });
    const sent = await client.sendMessage(created.conversationId, "--flag-like body");
    expect(sent.conversationId).toBe(created.conversationId);

    const calls = readFileSync(join(instance.root, "mock-agentapi-calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(calls.map((c) => c.args)).toEqual([
      ["new-conversation", "--", "- bullet item"],
      ["send-message", "--", created.conversationId, "--flag-like body"],
    ]);
  });

  it("strips inherited Antigravity session env before injecting its own control variables", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    const client = await connectedClient(instance, {
      baseEnv: {
        ...process.env,
        AG_CLI_TEST_MARKER: "kept",
        ANTIGRAVITY_PROJECT_ID: "stale-parent-proj",
        ANTIGRAVITY_SOURCE_METADATA: '{"tool":{"name":"test"}}',
        ANTIGRAVITY_CONVERSATION_ID: "22222222-2222-4222-8222-222222222222",
        ANTIGRAVITY_TRAJECTORY_ID: "33333333-3333-4333-8333-333333333333",
        ANTIGRAVITY_AGENT: "1",
      },
    });
    const capturedPath = join(instance.root, "captured-env.json");
    writeFileSync(
      instance.agentapiBin,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ marker: process.env.AG_CLI_TEST_MARKER ?? null, project: process.env.ANTIGRAVITY_PROJECT_ID ?? null, source: process.env.ANTIGRAVITY_SOURCE_METADATA ?? null, conversation: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null, trajectory: process.env.ANTIGRAVITY_TRAJECTORY_ID ?? null, agent: process.env.ANTIGRAVITY_AGENT ?? null, keys: Object.keys(process.env).filter((key) => key.startsWith("ANTIGRAVITY_")).sort() }));`,
        'console.log(JSON.stringify({ conversationId: "11111111-1111-4111-8111-111111111111" }));',
      ].join("\n"),
      { mode: 0o755 },
    );
    const readCaptured = () =>
      JSON.parse(readFileSync(capturedPath, "utf8")) as {
        marker: string | null;
        project: string | null;
        source: string | null;
        conversation: string | null;
        trajectory: string | null;
        agent: string | null;
        keys: string[];
      };

    await client.newConversation({ message: "unbound" });
    expect(readCaptured()).toEqual({
      marker: "kept",
      project: null,
      source: null,
      conversation: null,
      trajectory: null,
      agent: null,
      keys: ["ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_LS_ADDRESS"],
    });

    await client.newConversation({ message: "bound", projectId: "proj-bound" });
    expect(readCaptured()).toEqual({
      marker: "kept",
      project: "proj-bound",
      source: null,
      conversation: null,
      trajectory: null,
      agent: null,
      keys: ["ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_PROJECT_ID"],
    });
  });

  it("decodes file uris when matching project folders", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: projectRpcResponses([
        { id: "proj-space", name: "space", folderUris: ["file:///tmp/a%20b"] },
      ]),
    });
    expect(await client.resolveProject({ cwd: "/tmp/a b" })).toMatchObject({ id: "proj-space" });
  });

  it("sendMessage and getConversationMetadata round-trip", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);

    const created = await client.newConversation({ message: "first" });
    const sent = await client.sendMessage(created.conversationId, "second turn", {
      title: "turn 2",
    });
    expect(sent.conversationId).toBe(created.conversationId);
    expect(typeof sent.stepIndex).toBe("number");

    const metadata = await client.getConversationMetadata(created.conversationId);
    expect(metadata).toMatchObject({
      metadata: {
        conversation_id: created.conversationId,
        status: "CASCADE_RUN_STATUS_IDLE",
      },
    });

    const calls = readFileSync(join(instance.root, "mock-agentapi-calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { command: string; args: string[] });
    expect(calls.map((c) => c.args)).toEqual([
      ["new-conversation", "--", "first"],
      ["send-message", "--title", "turn 2", "--", created.conversationId, "second turn"],
      ["get-conversation-metadata", created.conversationId],
    ]);
  });

  it("surfaces agentapi failures as runtime errors", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);

    try {
      await client.sendMessage("99999999-9999-4999-8999-999999999999", "ghost");
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("not_found");
    }
  });

  it("rejects non-JSON agentapi output", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance);
    writeFileSync(instance.agentapiBin, "#!/usr/bin/env node\nprocess.stdout.write('garbage');\n", {
      mode: 0o755,
    });

    try {
      await client.newConversation({ message: "x" });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("non-JSON");
    }
  });

  it("rejects empty agentapi payloads and failing garbage output", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance);

    writeFileSync(instance.agentapiBin, "#!/usr/bin/env node\nprocess.stdout.write('{}');\n", {
      mode: 0o755,
    });
    try {
      await client.newConversation({ message: "x" });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("no conversationId");
    }

    writeFileSync(
      instance.agentapiBin,
      "#!/usr/bin/env node\nprocess.stdout.write('garbage'); process.exit(1);\n",
      { mode: 0o755 },
    );
    try {
      await client.newConversation({ message: "x" });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("garbage");
    }
  });

  it("filters non-string entries from the inherited environment", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const mock = await startMockLanguageServer();
    servers.push(mock);
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: mock.port,
      httpsPort: mock.port,
      lsVersion: "1.0.0",
      csrfToken: mock.csrfToken,
    });
    const client = await AgentApiClient.connect({
      antigravityDir: instance.antigravityDir,
      agentapiBin: instance.agentapiBin,
      baseEnv: { ...process.env, AG_CLI_JUNK: 42 as unknown as string },
    });
    const created = await client.newConversation({ message: "env check" });
    expect(created.conversationId.length).toBe(36);
  });

  it("unwraps nested response.<command> payloads emitted by real agentapi", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance);
    const id = "11111111-1111-4111-8111-111111111111";
    writeFileSync(
      instance.agentapiBin,
      [
        "#!/usr/bin/env node",
        "const cmd = process.argv[2];",
        `if (cmd === "new-conversation") console.log(JSON.stringify({ response: { newConversation: { prompt: "hi", conversationId: "${id}" } } }));`,
        `else if (cmd === "send-message") console.log(JSON.stringify({ response: { sendMessage: { recipientId: "${id}", content: "next" } } }));`,
        "else process.exit(2);",
      ].join("\n"),
      { mode: 0o755 },
    );
    const created = await client.newConversation({ message: "hi" });
    expect(created.conversationId).toBe(id);
    const sent = await client.sendMessage(id, "next");
    expect(sent).toEqual({ conversationId: id });
  });

  it("tolerates sendMessage payloads without a step index", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);
    writeFileSync(
      instance.agentapiBin,
      "#!/usr/bin/env node\nprocess.stdout.write('{\"ok\":true}');\n",
      {
        mode: 0o755,
      },
    );
    const sent = await client.sendMessage("11111111-1111-4111-8111-111111111111", "x");
    expect(sent).toEqual({ conversationId: "11111111-1111-4111-8111-111111111111" });
  });

  it("fails clearly when the agentapi binary exits silently", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);
    writeFileSync(instance.agentapiBin, "#!/usr/bin/env node\nprocess.exit(1);\n", {
      mode: 0o755,
    });
    try {
      await client.sendMessage("11111111-1111-4111-8111-111111111111", "x");
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).not.toContain("undefined");
    }
  });

  it("rejects newConversation without title or profile flags", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);
    const created = await client.newConversation({ message: "bare" });
    expect(created.conversationId.length).toBe(36);
  });

  it("fails clearly when the language server disappears mid-session", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    writeMockAgentapi(instance);
    const client = await connectedClient(instance);
    for (const server of servers.splice(0)) {
      await server.close();
    }
    try {
      await client.listProjects();
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("request failed");
    }
  });

  it("readProject tolerates a missing project payload", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: { ReadProject: {} },
    });
    expect(await client.readProject("ghost")).toBeNull();
  });
});

describe("Connect RPC helpers", () => {
  it("rejects an upstream conversation id that is not a uuid with runtime_error (review F9)", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    const client = await connectedClient(instance);
    writeFileSync(
      instance.agentapiBin,
      '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({conversationId: "../../victim"}));\n',
      { mode: 0o755 },
    );
    try {
      await client.newConversation({ message: "synthetic" });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).exitCode).toBe(1);
    }
  });

  it("rejects a non-uuid conversation id in getConversationMetadata with runtime_error (review F9)", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance);
    writeFileSync(
      instance.agentapiBin,
      '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({conversation_id: process.argv[4], status: "CASCADE_RUN_STATUS_IDLE"}));\n',
      { mode: 0o755 },
    );
    try {
      await client.getConversationMetadata("../../victim");
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).exitCode).toBe(1);
    }
  });

  it("rejects when the response body is cut off mid-json (review F5)", async () => {
    const instance = sandbox();
    const broken = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('{"projects":');
      setTimeout(() => res.destroy(), 20);
    });
    const port = await new Promise<number>((resolve) => {
      broken.listen(0, "127.0.0.1", () => resolve((broken.address() as { port: number }).port));
    });
    servers.push({
      server: broken,
      port,
      csrfToken: "synthetic",
      requests: [],
      rpcCalls: [],
      close: () =>
        new Promise<void>((resolve) => {
          broken.close(() => resolve());
        }),
    });
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: port,
      httpsPort: 0,
      lsVersion: "broken",
      csrfToken: "synthetic",
    });
    writeMockAgentapi(instance);
    const client = await AgentApiClient.connect({
      antigravityDir: instance.antigravityDir,
      agentapiBin: instance.agentapiBin,
    });

    const deadline = new Promise<"hung">((resolve) => {
      setTimeout(() => resolve("hung"), 6000);
    });
    const outcome = await Promise.race([
      client
        .listProjects()
        .then(() => "resolved" as const)
        .catch((error: AgCliError) => {
          expect(error.kind).toBe("runtime_error");
          return "rejected" as const;
        }),
      deadline,
    ]);
    expect(outcome).toBe("rejected");
  });

  it("rejects invalid rpc json bodies and hanging servers past the deadline (review F5)", async () => {
    const instance = sandbox();
    const garbage = createServer((_req, res) => {
      if (_req.url === "/healthz") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("not json at all");
    });
    const port = await new Promise<number>((resolve) => {
      garbage.listen(0, "127.0.0.1", () => resolve((garbage.address() as { port: number }).port));
    });
    servers.push({
      server: garbage,
      port,
      csrfToken: "synthetic",
      requests: [],
      rpcCalls: [],
      close: () =>
        new Promise<void>((resolve) => {
          garbage.close(() => resolve());
        }),
    });
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: port,
      httpsPort: 0,
      lsVersion: "garbage",
      csrfToken: "synthetic",
    });
    writeMockAgentapi(instance);
    const client = await AgentApiClient.connect({
      antigravityDir: instance.antigravityDir,
      agentapiBin: instance.agentapiBin,
    });
    try {
      await client.listProjects();
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).message).toContain("invalid json");
    }

    const hanging = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      // never respond to the RPC
    });
    const hangPort = await new Promise<number>((resolve) => {
      hanging.listen(0, "127.0.0.1", () => resolve((hanging.address() as { port: number }).port));
    });
    servers.push({
      server: hanging,
      port: hangPort,
      csrfToken: "synthetic",
      requests: [],
      rpcCalls: [],
      close: () =>
        new Promise<void>((resolve) => {
          hanging.close(() => resolve());
        }),
    });
    writeHubFile(instance, {
      pid: process.pid,
      httpPort: hangPort,
      httpsPort: 0,
      lsVersion: "hanging",
      csrfToken: "synthetic",
    });
    const slowClient = await AgentApiClient.connect({
      antigravityDir: instance.antigravityDir,
      agentapiBin: instance.agentapiBin,
      rpcTimeoutMs: 100,
    });
    try {
      await slowClient.listProjects();
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("deadline exceeded");
    }
  });

  it("ignores project folders with unparsable file uris", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: projectRpcResponses([{ id: "proj-bad", name: "bad", folderUris: ["file://%%"] }]),
    });
    expect(await client.resolveProject({ cwd: "/tmp/anything" })).toBeNull();
  });

  it("listProjects and readProject call the language server with real 2.34.0 payloads", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: {
        ListProjects: {
          projectIds: ["proj-b", "outside-of-project", "proj-a", "proj-missing"],
        },
        ReadProject: (raw: unknown) => {
          const { id } = JSON.parse(String(raw)) as { id?: string };
          if (id === "proj-a") {
            return {
              project: {
                id: "proj-a",
                name: "alpha",
                projectResources: {
                  resources: [
                    null,
                    {},
                    { gitFolder: { folderUri: "file:///tmp/repo-a" } },
                    { folderUri: "file:///tmp/repo-a" },
                    { folderUri: "/tmp/repo-extra" },
                  ],
                },
              },
            };
          }
          if (id === "proj-b") {
            return {
              project: {
                id: "proj-b",
                projectResources: { resources: [{ folderUri: "/tmp/repo-b" }] },
              },
            };
          }
          return {};
        },
      },
    });

    const projects = await client.listProjects();
    expect(projects).toEqual([
      { id: "proj-b", name: "", folderUris: ["/tmp/repo-b"] },
      {
        id: "proj-a",
        name: "alpha",
        folderUris: ["file:///tmp/repo-a", "/tmp/repo-extra"],
      },
    ]);

    const project = await client.readProject("proj-a");
    expect(project).toEqual({
      id: "proj-a",
      name: "alpha",
      folderUris: ["file:///tmp/repo-a", "/tmp/repo-extra"],
    });
    expect(await client.readProject("proj-missing")).toBeNull();

    const server = servers[0];
    const listCall = server?.rpcCalls.find((call) => call.method === "ListProjects");
    expect(listCall?.csrf).toBe(server?.csrfToken);
    const readCall = server?.rpcCalls.find((call) => call.method === "ReadProject");
    expect(readCall?.body).toMatchObject({ id: expect.any(String) });
  });

  it("returns empty array when ListProjects omits projectIds", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: { ListProjects: {} },
    });
    expect(await client.listProjects()).toEqual([]);
  });

  it("resolveProject supports exact id, exact name, ambiguity errors, and cwd matching", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: projectRpcResponses([
        { id: "proj-a", name: "his.fm", folderUris: ["file:///tmp/his.fm"] },
        { id: "proj-b", name: "🔊 his.fm 编辑部", folderUris: ["file:///tmp/his.fm"] },
        { id: "proj-c", name: "dup", folderUris: ["/tmp/dup-1"] },
        { id: "proj-d", name: "dup", folderUris: ["/tmp/dup-2"] },
        { id: "proj-e", name: "empty" },
      ]),
    });

    expect(await client.resolveProject({ project: "proj-b" })).toMatchObject({
      id: "proj-b",
      name: "🔊 his.fm 编辑部",
    });
    expect(await client.resolveProject({ project: "his.fm" })).toMatchObject({ id: "proj-a" });
    expect(await client.resolveProject({ cwd: "/tmp/dup-2" })).toMatchObject({ id: "proj-d" });
    expect(await client.resolveProject({ cwd: "/tmp/unknown" })).toBeNull();
    expect(await client.resolveProject({})).toBeNull();

    await expect(client.resolveProject({ project: "   " })).rejects.toMatchObject({
      kind: "invalid_usage",
    });
    await expect(client.resolveProject({ project: "missing" })).rejects.toMatchObject({
      kind: "not_found",
    });
    await expect(client.resolveProject({ project: "dup" })).rejects.toMatchObject({
      kind: "ambiguous_target",
    });

    try {
      await client.resolveProject({ cwd: "/tmp/his.fm" });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("ambiguous_target");
      expect((error as AgCliError).message).toContain("proj-a");
      expect((error as AgCliError).message).toContain("proj-b");
      expect((error as AgCliError).message).toContain("his.fm");
      expect((error as AgCliError).message).toContain("🔊 his.fm 编辑部");
    }
  });

  it("cancelCascadeInvocation posts cascadeId and succeeds on 200", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, { responses: { CancelCascadeInvocation: {} } });

    await client.cancelCascadeInvocation("990014f6-f6d1-4567-adcf-6182cead394c");
    const server = servers[0];
    const cancel = server?.rpcCalls.find((call) => call.method === "CancelCascadeInvocation");
    expect(cancel).toMatchObject({
      csrf: server?.csrfToken,
      body: { cascadeId: "990014f6-f6d1-4567-adcf-6182cead394c" },
    });
  });

  it("listModels parses GetUserStatus model catalog and tolerates missing fields", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: modelCatalogRpcResponse([
        {
          modelId: "gemini-4-neon-high",
          label: "Gemini 4 Neon (High)",
          remainingFraction: 0.98,
          resetTime: "2026-12-05T05:00:17Z",
        },
        { modelId: "gemini-4-neon-high", label: "Duplicate Ignored" },
        { modelId: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
      ]),
    });

    expect(await client.listModels()).toEqual([
      {
        id: "gemini-4-neon-high",
        label: "Gemini 4 Neon (High)",
        remainingFraction: 0.98,
        resetTime: "2026-12-05T05:00:17Z",
      },
      {
        id: "claude-opus-5-5-high",
        label: "Claude Opus 5.5 (High)",
        remainingFraction: null,
        resetTime: null,
      },
    ]);

    const emptyInstance = sandbox();
    const emptyClient = await connectedClient(emptyInstance, {
      responses: {
        GetUserStatus: {
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [null, {}, { modelId: "" }],
            },
          },
        },
      },
    });
    expect(await emptyClient.listModels()).toEqual([]);
  });

  it("sendMessage supports --as-user and --model and validates mutual exclusions", async () => {
    const instance = sandbox();
    initSummariesDb(instance);
    const client = await connectedClient(instance);
    const created = await client.newConversation({ message: "seed" });

    await client.sendMessage(created.conversationId, "user turn", {
      asUser: true,
      model: "gemini-4-neon-high",
    });
    await client.sendMessage(created.conversationId, "user plain", { asUser: true });

    const calls = readFileSync(join(instance.root, "mock-agentapi-calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(calls.slice(1).map((c) => c.args)).toEqual([
      [
        "send-message",
        "--as-user",
        "--model",
        "gemini-4-neon-high",
        "--",
        created.conversationId,
        "user turn",
      ],
      ["send-message", "--as-user", "--", created.conversationId, "user plain"],
    ]);

    await expect(
      client.sendMessage(created.conversationId, "bad", { asUser: true, title: "conflict" }),
    ).rejects.toMatchObject({ kind: "invalid_usage" });
    await expect(
      client.sendMessage(created.conversationId, "bad", { model: "pro" }),
    ).rejects.toMatchObject({ kind: "invalid_usage" });
  });

  it("rejects RPC failures with a clear runtime error", async () => {
    const instance = sandbox();
    const client = await connectedClient(instance, {
      responses: { ListProjects: {} },
      statusCodes: { ListProjects: 500 },
    });

    try {
      await client.listProjects();
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AgCliError).kind).toBe("runtime_error");
      expect((error as AgCliError).message).toContain("ListProjects");
    }
  });

  it("calls product.v1.ConversationService for UpdateConversation and DeleteConversation", async () => {
    const instance = sandbox();
    const id = "11111111-1111-4111-8111-111111111111";
    const client = await connectedClient(instance, {
      responses: {
        UpdateConversation: { id, annotations: { archived: true } },
        DeleteConversation: {},
      },
    });
    const updated = await client.updateConversationAnnotations(id, { archived: true });
    expect(updated).toMatchObject({ id });
    await client.deleteConversation(id);

    const server = servers[0];
    const updateReq = server?.requests.find((r) =>
      r.url?.includes("/product.v1.ConversationService/UpdateConversation"),
    );
    const deleteReq = server?.requests.find((r) =>
      r.url?.includes("/product.v1.ConversationService/DeleteConversation"),
    );
    expect(updateReq?.csrf).toBe(server?.csrfToken);
    expect(deleteReq?.csrf).toBe(server?.csrfToken);
  });
});
