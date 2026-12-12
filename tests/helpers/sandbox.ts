import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Sandbox {
  root: string;
  agCliHome: string;
  configDir: string;
  antigravityDir: string;
  agentapiBin: string;
  daemonDir: string;
  summariesDbPath: string;
  brainDir: string;
  env: Record<string, string>;
  cleanup(): void;
}

export interface HubInfo {
  pid: number;
  httpPort: number;
  httpsPort: number;
  lsVersion: string;
  csrfToken: string;
}

export interface MockLanguageServer {
  server: Server;
  port: number;
  csrfToken: string;
  requests: Array<{ method: string | undefined; url: string | undefined; csrf?: string }>;
  rpcCalls: Array<{ method: string; body: unknown; csrf?: string }>;
  close(): Promise<void>;
}

export type TranscriptStep = Record<string, unknown> & {
  step_index?: number;
  type?: string;
  status?: string;
};

const SUMMARIES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT,
    preview TEXT,
    step_count INTEGER NOT NULL DEFAULT 0,
    last_modified_time TEXT,
    workspace_uris TEXT,
    status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE',
    source TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    parent_conversation_id TEXT,
    nesting_depth INTEGER NOT NULL DEFAULT 0,
    not_fully_idle INTEGER NOT NULL DEFAULT 0,
    killed INTEGER NOT NULL DEFAULT 0,
    last_user_input_step_index INTEGER,
    app_data_dir TEXT NOT NULL DEFAULT ''
  );
`;

// Ambient caller variables leak into subprocess tests when the suite itself runs
// inside an Antigravity or hc session; e2e runs must neutralize them so target
// resolution behaves as if the CLI ran from a plain terminal.
export function isolatedSubprocessEnv(): Record<string, string> {
  return {
    HC_TERMINAL_ID: "",
    AG_CLI_CALLER_ID: "",
    ANTIGRAVITY_CONVERSATION_ID: "",
    ANTIGRAVITY_PROJECT_ID: "",
  };
}

export function createSandbox(prefix = "ag-cli-test"): Sandbox {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const agCliHome = join(root, "ag-cli-home");
  const configDir = join(root, "ag-cli-config");
  const antigravityDir = join(root, "antigravity");
  const agentapiBin = join(root, "bin", "mock-agentapi");

  mkdirSync(agCliHome, { recursive: true });
  mkdirSync(join(configDir, "templates"), { recursive: true });
  mkdirSync(join(antigravityDir, "daemon"), { recursive: true });
  mkdirSync(join(antigravityDir, "brain"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });

  return {
    root,
    agCliHome,
    configDir,
    antigravityDir,
    agentapiBin,
    daemonDir: join(antigravityDir, "daemon"),
    summariesDbPath: join(antigravityDir, "conversation_summaries.db"),
    brainDir: join(antigravityDir, "brain"),
    env: {
      AG_CLI_HOME: agCliHome,
      AG_CLI_CONFIG_DIR: configDir,
      AG_CLI_ANTIGRAVITY_DIR: antigravityDir,
      AG_CLI_AGENTAPI_BIN: agentapiBin,
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function writeHubFile(sandbox: Sandbox, info: HubInfo): string {
  const path = join(sandbox.daemonDir, `hub_${info.httpPort}.json`);
  writeFileSync(path, `${JSON.stringify(info)}\n`);
  return path;
}

export interface MockRpcOptions {
  responses?: Record<string, unknown | ((body: unknown) => unknown)>;
  statusCodes?: Record<string, number>;
}

export interface MockProjectFixture {
  id: string;
  name: string;
  folderUris?: string[];
  resources?: unknown[];
}

export interface MockModelFixture {
  modelId: string;
  label: string;
  remainingFraction?: number | null;
  resetTime?: string | null;
}

export function modelCatalogRpcResponse(
  models: MockModelFixture[],
): NonNullable<MockRpcOptions["responses"]> {
  return {
    GetUserStatus: {
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: models.map((model) => ({
            modelId: model.modelId,
            label: model.label,
            ...(model.remainingFraction !== undefined || model.resetTime !== undefined
              ? {
                  quotaInfo: {
                    ...(model.remainingFraction !== undefined && model.remainingFraction !== null
                      ? { remainingFraction: model.remainingFraction }
                      : {}),
                    ...(model.resetTime !== undefined && model.resetTime !== null
                      ? { resetTime: model.resetTime }
                      : {}),
                  },
                }
              : {}),
          })),
        },
      },
    },
  };
}

export function projectRpcResponses(
  projects: MockProjectFixture[],
): NonNullable<MockRpcOptions["responses"]> {
  const byId = new Map(projects.map((project) => [project.id, project]));
  return {
    ListProjects: { projectIds: projects.map((project) => project.id) },
    ReadProject: (raw: unknown) => {
      let parsed: { id?: string } = {};
      try {
        parsed = JSON.parse(typeof raw === "string" ? raw : "{}") as { id?: string };
      } catch {
        parsed = {};
      }
      const found = typeof parsed.id === "string" ? byId.get(parsed.id) : undefined;
      if (found === undefined) {
        return {};
      }
      const resources =
        found.resources ??
        (found.folderUris ?? []).map((uri) => ({ gitFolder: { folderUri: uri } }));
      return {
        project: {
          id: found.id,
          name: found.name,
          projectResources: { resources },
        },
      };
    },
  };
}

export function startMockLanguageServer(options: MockRpcOptions = {}): Promise<MockLanguageServer> {
  const requests: MockLanguageServer["requests"] = [];
  const rpcCalls: MockLanguageServer["rpcCalls"] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    const rpcMethod = url.startsWith("/exa.language_server_pb.LanguageServerService/")
      ? url.slice("/exa.language_server_pb.LanguageServerService/".length)
      : url.startsWith("/product.v1.ConversationService/")
        ? url.slice("/product.v1.ConversationService/".length)
        : null;
    const csrfHeader = (req.headers["x-codeium-csrf-token"] ??
      req.headers["x-antigravity-csrf-token"]) as string | undefined;
    requests.push({
      method: req.method,
      url,
      csrf: csrfHeader,
    });
    const reply = (status: number, body: unknown) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on("end", () => {
        if (rpcMethod !== null) {
          let parsed: unknown = null;
          try {
            parsed = raw.length > 0 ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          rpcCalls.push({
            method: rpcMethod,
            body: parsed,
            csrf: csrfHeader,
          });
        }
        let payload = body;
        const configured = rpcMethod === null ? undefined : options.responses?.[rpcMethod];
        if (typeof configured === "function") {
          payload = (configured as (body: unknown) => unknown)(raw);
        }
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    };

    if (url === "/healthz") {
      reply(200, { status: "ok" });
      return;
    }
    if (rpcMethod !== null) {
      const configured = options.responses?.[rpcMethod];
      const body = typeof configured === "function" ? null : (configured ?? {});
      reply(options.statusCodes?.[rpcMethod] ?? 200, body);
      return;
    }
    reply(404, { error: "not_found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        throw new Error("mock language server did not bind to a tcp port");
      }
      resolve({
        server,
        port: address.port,
        csrfToken: randomUUID(),
        requests,
        rpcCalls,
        close: () =>
          new Promise<void>((onClosed) => {
            server.close(() => onClosed());
          }),
      });
    });
  });
}

export function initSummariesDb(sandbox: Sandbox): DatabaseSync {
  const db = new DatabaseSync(sandbox.summariesDbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 3000;");
  db.exec(SUMMARIES_SCHEMA);
  return db;
}

export function conversationBrainDir(sandbox: Sandbox, conversationId: string): string {
  return join(sandbox.brainDir, conversationId);
}

export function transcriptPath(sandbox: Sandbox, conversationId: string): string {
  return join(
    conversationBrainDir(sandbox, conversationId),
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

export function readTranscript(sandbox: Sandbox, conversationId: string): TranscriptStep[] {
  const path = transcriptPath(sandbox, conversationId);
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TranscriptStep);
}

export function runAgentapi(
  sandbox: Sandbox,
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(sandbox.agentapiBin, args, {
    encoding: "utf8",
    env: { ...process.env, ...sandbox.env, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const MOCK_AGENTAPI_SCRIPT = (antigravityDir: string): string => `#!/usr/bin/env node
"use strict";
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ANTIGRAVITY_DIR = ${JSON.stringify(antigravityDir)};
const SUMMARIES_DB = join(ANTIGRAVITY_DIR, "conversation_summaries.db");
const ASYNC = process.env.AG_MOCK_AGENTAPI_ASYNC === "1";
const MODE = process.env.AG_MOCK_AGENTAPI_MODE || (ASYNC ? "async" : "done");
const DELAY_MS = Number(process.env.AG_MOCK_AGENTAPI_DELAY_MS || 0);
const SCHEMA = ${JSON.stringify(SUMMARIES_SCHEMA)};

function sleep(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function openDb() {
  const db = new DatabaseSync(SUMMARIES_DB);
  db.exec("PRAGMA busy_timeout = 3000;");
  db.exec(SCHEMA);
  return db;
}

function transcriptPath(id) {
  return join(ANTIGRAVITY_DIR, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

function ensureConversation(id) {
  mkdirSync(join(ANTIGRAVITY_DIR, "brain", id, ".system_generated", "logs"), { recursive: true });
  const path = transcriptPath(id);
  if (!existsSync(path)) writeFileSync(path, "");
}

function lastStepIndex(id) {
  const path = transcriptPath(id);
  if (!existsSync(path)) return -1;
  const lines = readFileSync(path, "utf8").split("\\n").filter(Boolean);
  if (lines.length === 0) return -1;
  return JSON.parse(lines[lines.length - 1]).step_index;
}

function appendStep(id, index, type, status, extra) {
  const step = {
    step_index: index,
    source: type === "USER_INPUT" ? "USER" : "PLANNER",
    type: type,
    status: status,
    created_at: new Date().toISOString(),
    content: "",
    thinking: null,
    tool_calls: [],
    input_tokens: 120,
    cache_read_tokens: 0,
    output_tokens: 64,
    truncated_fields: [],
  };
  Object.assign(step, extra || {});
  appendFileSync(transcriptPath(id), JSON.stringify(step) + "\\n");
}

function saveSummary(db, id, title, stepCount, status, notFullyIdle, lastUserInputStep) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO conversation_summaries" +
      " (conversation_id, title, preview, step_count, last_modified_time, status, not_fully_idle, killed, last_user_input_step_index)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)" +
      " ON CONFLICT(conversation_id) DO UPDATE SET" +
      " step_count = excluded.step_count, status = excluded.status, not_fully_idle = excluded.not_fully_idle," +
      " last_modified_time = excluded.last_modified_time, last_user_input_step_index = excluded.last_user_input_step_index"
  ).run(id, title || "", "", stepCount, now, status, notFullyIdle, lastUserInputStep);
}

function runTurn(db, id, title, message, model) {
  const inbound = lastStepIndex(id) + 1;
  appendStep(id, inbound, "USER_INPUT", "DONE", { content: message });
  sleep(DELAY_MS);

  if (MODE === "stuck") {
    saveSummary(db, id, title, inbound + 1, "CASCADE_RUN_STATUS_RUNNING", 1, inbound);
    return;
  }
  if (MODE === "error") {
    appendStep(id, inbound + 1, "GENERIC", "ERROR", { content: "mock failure" });
    saveSummary(db, id, title, inbound + 2, "CASCADE_RUN_STATUS_IDLE", 0, inbound);
    return;
  }
  if (MODE === "blocked") {
    appendStep(id, inbound + 1, "GENERIC", "WAITING", {
      tool_calls: [{ name: "ask_question", status: "WAITING", arguments: { question: "Approve the plan?" } }],
    });
    saveSummary(db, id, title, inbound + 2, "CASCADE_RUN_STATUS_RUNNING", 1, inbound);
    return;
  }

  appendStep(id, inbound + 1, "GENERIC", "DONE", {
    thinking: "planning",
    tool_calls: [{ name: "read_file", status: "DONE", arguments: { path: "package.json" } }],
  });
  sleep(DELAY_MS);
  const resolvedModel = model || process.env.AG_MOCK_AGENTAPI_MODEL || "";
  appendStep(id, inbound + 2, "PLANNER_RESPONSE", "DONE", {
    content: "Mock reply for: " + message,
    output_tokens: 128,
    ...(resolvedModel ? { model: resolvedModel } : {}),
  });
  saveSummary(db, id, title, inbound + 3, "CASCADE_RUN_STATUS_IDLE", 0, inbound);
}

function parseFlags(argv, allowed, booleans = []) {
  const flags = {};
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (!arg.startsWith("-") || arg === "-") {
      break;
    }
    if (arg === "--") {
      i += 1;
      break;
    }
    const raw = arg.startsWith("--") ? arg.slice(2) : arg.slice(1);
    const eq = raw.indexOf("=");
    const key = eq >= 0 ? raw.slice(0, eq) : raw;
    if (!allowed.includes(key) && !booleans.includes(key)) {
      process.stderr.write("flag provided but not defined: -" + key + "\\n");
      process.exit(2);
    }
    if (booleans.includes(key)) {
      flags[key] = eq >= 0 ? raw.slice(eq + 1) !== "false" : true;
      i += 1;
    } else if (eq >= 0) {
      flags[key] = raw.slice(eq + 1);
      i += 1;
    } else if (i + 1 < argv.length) {
      flags[key] = argv[i + 1];
      i += 2;
    } else {
      process.stderr.write("flag needs an argument: -" + key + "\\n");
      process.exit(2);
    }
  }
  return { flags, positional: argv.slice(i) };
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

function logCall(command) {
  try {
    appendFileSync(
      join(ANTIGRAVITY_DIR, "..", "mock-agentapi-calls.jsonl"),
      JSON.stringify({
        command: String(command),
        args: process.argv.slice(2),
        ls: process.env.ANTIGRAVITY_LS_ADDRESS || null,
        csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || null,
        project: process.env.ANTIGRAVITY_PROJECT_ID || null,
      }) + "\\n"
    );
  } catch {
    // logging is best effort
  }
}

function deferTurn(id, title, message) {
  const { spawn } = require("node:child_process");
  const helper = join(ANTIGRAVITY_DIR, "..", "bin", "mock-agentapi-deferred.js");
  const child = spawn(process.execPath, [helper, id, title, message], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, AG_MOCK_AGENTAPI_SELF: process.argv[1] },
  });
  child.unref();
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const rest = argv.slice(1);
  if (command === "__deferred") {
    const db = openDb();
    const id = rest[0];
    const title = rest[1] || "";
    const message = rest[2] || "";
    ensureConversation(id);
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)" +
        " ON CONFLICT(conversation_id) DO NOTHING"
    ).run(id, title);
    runTurn(db, id, title, message);
    return;
  }
  logCall(command);
  const db = openDb();

  if (command === "new-conversation") {
    const { flags, positional } = parseFlags(rest, ["model", "title", "profile"]);
    const prompt = positional[0] || "";
    const title = flags.title || "";
    const id = randomUUID();
    ensureConversation(id);
    if (MODE === "async") {
      deferTurn(id, title, prompt);
      emit({ conversationId: id });
      return;
    }
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)"
    ).run(
      id,
      title,
      JSON.stringify({
        ls: process.env.ANTIGRAVITY_LS_ADDRESS || null,
        csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || null,
        project: process.env.ANTIGRAVITY_PROJECT_ID || null,
      })
    );
    runTurn(db, id, title, prompt, flags.model);
    emit({ conversationId: id });
    return;
  }
  if (command === "send-message") {
    const { flags, positional } = parseFlags(rest, ["title", "model"], ["as-user"]);
    if (flags["as-user"] && flags.title !== undefined) {
      emit({ error: "--title is not allowed with --as-user" });
      process.exit(2);
    }
    if (flags.model !== undefined && !flags["as-user"]) {
      emit({ error: "--model requires --as-user" });
      process.exit(2);
    }
    const id = positional[0];
    const content = positional[1] || "";
    const row = db
      .prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?")
      .get(id);
    if (!row) {
      emit({ error: "not_found", conversationId: id });
      process.exit(1);
    }
    ensureConversation(id);
    const title = flags.title || row.title || "";
    if (MODE === "async") {
      deferTurn(id, title, content);
      emit({ conversationId: id, stepIndex: lastStepIndex(id) + 1 });
      return;
    }
    const inbound = lastStepIndex(id) + 1;
    runTurn(db, id, title, content, flags.model);
    emit({ conversationId: id, stepIndex: inbound });
    return;
  }
  if (command === "get-conversation-metadata") {
    const { positional } = parseFlags(rest, []);
    const row = db
      .prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?")
      .get(positional[0]);
    if (!row) {
      emit({ error: "not_found" });
      process.exit(1);
    }
    emit({ response: { conversationMetadata: { metadata: row } } });
    return;
  }
  process.stderr.write("mock-agentapi: unknown command " + String(command) + "\\n");
  process.exit(2);
}

main();
`;

export function writeMockAgentapi(sandbox: Sandbox): string {
  writeFileSync(sandbox.agentapiBin, MOCK_AGENTAPI_SCRIPT(sandbox.antigravityDir), { mode: 0o755 });
  writeFileSync(
    join(sandbox.root, "bin", "mock-agentapi-deferred.js"),
    MOCK_AGENTAPI_DEFERRED_SCRIPT,
    { mode: 0o755 },
  );
  return sandbox.agentapiBin;
}

const MOCK_AGENTAPI_DEFERRED_SCRIPT = `#!/usr/bin/env node
"use strict";
const { spawn } = require("node:child_process");
const delay = Number(process.env.AG_MOCK_AGENTAPI_ASYNC_DELAY_MS || 500);
setTimeout(() => {
  const child = spawn(
    process.execPath,
    [process.env.AG_MOCK_AGENTAPI_SELF, "__deferred", ...process.argv.slice(2)],
    { stdio: "ignore", env: process.env }
  );
  child.unref();
}, delay);
`;

export function readMockAgentapiCalls(sandbox: Sandbox): Array<{
  command: string;
  args: string[];
  ls: string | null;
  csrf: string | null;
  project: string | null;
}> {
  const path = join(sandbox.root, "mock-agentapi-calls.jsonl");
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

export interface MockNpmOptions {
  latestVersion?: string;
  viewVersions?: Record<string, string>;
  viewFail?: { code?: number; stderr: string };
  installFail?: { code?: number; stderr: string };
}

export function writeMockNpm(sandbox: Sandbox, options: MockNpmOptions = {}): string {
  const binPath = join(sandbox.root, "bin", "mock-npm");
  const logPath = join(sandbox.root, "mock-npm-calls.jsonl");
  const config = JSON.stringify({
    logPath,
    latestVersion: options.latestVersion ?? "0.3.0",
    viewVersions: options.viewVersions ?? {},
    viewFail: options.viewFail ?? null,
    installFail: options.installFail ?? null,
  });
  const script = `#!/usr/bin/env node
"use strict";
const { appendFileSync } = require("node:fs");
const cfg = ${config};
const argv = process.argv.slice(2);
appendFileSync(cfg.logPath, JSON.stringify({ argv, envRegistry: process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry || null }) + "\\n");

const sub = argv[0];
if (sub === "view") {
  if (cfg.viewFail) {
    process.stderr.write(cfg.viewFail.stderr + "\\n");
    process.exit(cfg.viewFail.code || 1);
  }
  const spec = argv[1] || "";
  const atIndex = spec.lastIndexOf("@");
  const tag = atIndex > 0 ? spec.slice(atIndex + 1) : "latest";
  const resolved = Object.prototype.hasOwnProperty.call(cfg.viewVersions, tag)
    ? cfg.viewVersions[tag]
    : (tag === "latest" ? cfg.latestVersion : tag);
  if (resolved) {
    process.stdout.write(resolved + "\\n");
  }
  process.exit(0);
}
if (sub === "install") {
  if (cfg.installFail) {
    process.stderr.write(cfg.installFail.stderr + "\\n");
    process.exit(cfg.installFail.code || 1);
  }
  process.stdout.write("changed 2 packages in 1s\\n");
  process.exit(0);
}
process.stderr.write("mock-npm: unexpected command " + String(sub) + "\\n");
process.exit(2);
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

export function readMockNpmCalls(sandbox: Sandbox): Array<{
  argv: string[];
  envRegistry: string | null;
}> {
  const path = join(sandbox.root, "mock-npm-calls.jsonl");
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}
