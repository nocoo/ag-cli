import { AgCliError } from "../types/protocol";
import { runArchiveCommand } from "./commands/archive";
import { runControlCommand } from "./commands/control";
import { runEventsCommand } from "./commands/events";
import { runGetCommand } from "./commands/get";
import { runLabelCommand } from "./commands/label";
import { runLsCommand } from "./commands/ls";
import { runModelsCommand } from "./commands/models";
import { runProjectsCommand } from "./commands/projects";
import { runReadCommand } from "./commands/read";
import { runRunCommand } from "./commands/run";
import { runSearchCommand } from "./commands/search";
import { runSendCommand } from "./commands/send";
import { runStatusCommand } from "./commands/status";
import { runTemplatesCommand } from "./commands/templates";
import { runUpdateCommand } from "./commands/update";
import { runWaitCommand } from "./commands/wait";
import { emitError, emitJson, emitText, resolveMode, type StreamLike } from "./format";
import { CLI_SCHEMA } from "./schema";
import { skillManual } from "./skill";
import { PACKAGE_VERSION } from "./version";

export interface CliContext {
  stdout: StreamLike;
  stderr: StreamLike;
  env: Record<string, string | undefined>;
}

export interface ParsedFlags {
  flags: Set<string>;
  values: Map<string, string>;
  repeatable: Map<string, string[]>;
  positionals: string[];
}

const USAGE = `ag-cli - dispatch tasks to local Antigravity conversations and collect results

Usage: ag-cli <command> [options]

Conversations
  run [prompt]                Start (or --reuse) a conversation and wait (--bg: don't wait)
  ls                          List active conversations (--all: include killed/unmanaged)
  get [c]                     Show observed state, status, tokens, and artifacts
  read [c]                    Print the latest reply and artifacts (--steps: show trace)
  label <c> <k=v...>          Set or clear labels (key= removes)
  kill <c>                    Cancel a running turn or mark conversation terminated
  rm <c>                      Remove a conversation from registry (--purge-brain / --delete)
  archive <c>                 Archive or --unarchive a conversation via ConversationService
  search <query>              Full-text search conversations via native FTS5 index

Talk & Wait
  send <c> <text>             Send a message to a conversation (--wait: wait for turn)
  wait [c]                    Wait until done, blocked, or error (--children: any|all)
  interrupt <c>               Cancel the currently running turn in a conversation

More
  status                      Inspect Antigravity daemon, database, and agentapi health
  events                      Follow state and step changes live (JSON Lines when piped)
  projects                    List registered Antigravity projects
  models                      List available Antigravity models and quota
  templates                   List templates (~/.config/ag-cli/templates)
  update                      Check or install @nocoo/ag updates from npm
  schema                      Print the CLI/API JSON Schema

Run ag-cli --version for version info or ag-cli --skill for the embedded manual.

<c> is a target like c7, a name (clip-worker), a UUID prefix, or a full UUID.
Piped output is JSON except run (text summary) and read (Markdown reply).
Use ag-cli <command> --help for exact arguments.`;

const COMMAND_HELP: Record<string, string> = {
  run: `Usage: ag-cli run [options] [template] <prompt>

Start (or --reuse) a conversation and wait until done, blocked, error, or timeout.

Options:
  --bg                  Dispatch and return immediately without waiting
  --name <name>         Assign a unique alias (^[a-z0-9][a-z0-9_-]{0,31}$)
  --reuse               Reuse an active conversation with --name if it exists
  --cwd <dir>           Working directory (auto-resolves matching project)
  --project <id|name>   Bind to a specific Antigravity project
  --model <model>       Model tier (flash_lite|flash|pro) or exact model ID
  --profile <profile>   Pass --profile to agentapi new-conversation
  --title <title>       Sidebar title (defaults to --name or prompt prefix)
  --label <k=v>         Attach label (repeatable)
  --parent <c>          Explicit parent conversation
  --no-parent           Do not bind caller as parent
  --no-notify           Do not inject <ag-cli> callback envelope
  --raw                 Send prompt verbatim without envelope or cwd context
  --timeout <sec>       Wait timeout in seconds (default 180; 0 waits forever)
  --json                Force JSON output`,
  ls: `Usage: ag-cli ls [options]

List active conversations (piped output is JSON).

Options:
  --all                 Include killed and unmanaged conversations
  --managed             Only list ag-cli managed conversations
  --include-archived    Include archived conversations
  --source <app|cli>    Filter by Antigravity surface (app or cli)
  --status <status>     Filter by idle|working|done|blocked|error
  --project <id|name>   Filter by project ID or name
  --label <k=v>         Filter by label (repeatable, AND)
  --children            Only list children of the caller conversation
  --limit <n>           Maximum rows to return
  --json                Force JSON output`,
  get: `Usage: ag-cli get [options] [c]

Show observed status, model, turn count, tokens, labels, and artifacts.

Options:
  --json                Force JSON output`,
  read: `Usage: ag-cli read [options] [c]

Print the latest reply and artifacts, or trace steps.

Options:
  --turns <n>           Include the last N turns (default 1)
  --steps               Show step trace instead of final reply
  --lines <n>           Limit --steps output to last N lines (default 50)
  --full                Merge untruncated fields from transcript_full.jsonl
  --artifact <name>     Print a single brain artifact file verbatim
  --json                Force JSON output`,
  label: `Usage: ag-cli label [options] <c> <k=v...>

Set or clear labels on a managed conversation (use key= to remove).

Options:
  --json                Force JSON output`,
  kill: `Usage: ag-cli kill [options] <c>

Cancel any running turn and mark the conversation terminated in state.db.

Options:
  --json                Force JSON output`,
  rm: `Usage: ag-cli rm [options] <c>

Remove a conversation from state.db (accepts terminated aliases after kill).

Options:
  --purge-brain         Delete local brain/<id> artifact directory
  --delete              Permanently delete upstream via ConversationService
  --json                Force JSON output`,
  archive: `Usage: ag-cli archive [options] <c>

Archive or unarchive a conversation via product.v1.ConversationService.

Options:
  --unarchive           Clear archived flag instead of archiving
  --json                Force JSON output`,
  search: `Usage: ag-cli search [options] <query...>

Full-text search conversations via Antigravity's native FTS5 index.

Options:
  --limit <n>           Maximum matching conversations to return (default 20)
  --include-archived    Include archived conversations in search results
  --raw                 Pass raw FTS5 MATCH expression without auto-escaping
  --json                Force JSON output`,
  send: `Usage: ag-cli send [options] <c> <text>

Send a follow-up message to an existing conversation.

Options:
  --wait                Wait until the new turn settles
  --timeout <sec>       Wait timeout in seconds (default 180)
  --if <status>         Require current status (idle|done|working); exit 3 on mismatch
  --force               Allow sending to a blocked conversation
  --title <title>       Message title (cannot be combined with --as-user)
  --as-user             Send as user (restricted to Antigravity sidecars)
  --model <model>       Override model (requires --as-user)
  --no-notify           Do not inject <ag-cli> callback envelope
  --raw                 Send text verbatim
  --json                Force JSON output`,
  wait: `Usage: ag-cli wait [options] [c]

Event-driven wait until done, blocked, error, message, or timeout (exit 124).

Options:
  --children <any|all>  Wait on caller's (or target's) child conversations
  --timeout <sec>       Wait timeout in seconds (default 180; 0 waits forever)
  --json                Force JSON output`,
  interrupt: `Usage: ag-cli interrupt [options] <c>

Cancel the currently running turn while keeping the conversation active.

Options:
  --json                Force JSON output`,
  status: `Usage: ag-cli status [options]

Inspect Antigravity daemon, conversation_summaries.db, agentapi, and state.db.

Options:
  --json                Force JSON output`,
  doctor: `Usage: ag-cli doctor [options]

Alias for ag-cli status.

Options:
  --json                Force JSON output`,
  events: `Usage: ag-cli events [options]

Stream live state, step, turn, artifact, and heartbeat events (NDJSON when piped).

Options:
  --target <c>          Follow a single conversation
  --children-of <c>     Follow children of a conversation
  --label <k=v>         Filter by label (repeatable)
  --heartbeat-ms <ms>   Heartbeat interval in ms (default 15000)
  --json                Force JSON Lines output`,
  projects: `Usage: ag-cli projects [options]

List registered Antigravity projects from the local language server.

Options:
  --json                Force JSON output`,
  models: `Usage: ag-cli models [options]

List available Antigravity models and remaining quota.

Options:
  --json                Force JSON output`,
  templates: `Usage: ag-cli templates [options]

List role templates under ~/.config/ag-cli/templates/*.md.

Options:
  --json                Force JSON output`,
  update: `Usage: ag-cli update [options]

Check or install @nocoo/ag updates from npm.

Options:
  --check               Check for updates without installing
  --version <ver>       Install a specific version
  --registry <url>      Explicit npm registry URL
  --force               Reinstall even if already up to date
  --json                Force JSON output`,
  schema: `Usage: ag-cli schema

Print the CLI/API JSON Schema to stdout.`,
};

export function parseCommandFlags(
  args: string[],
  spec: { booleans: string[]; values: string[]; repeatables?: string[] },
): ParsedFlags {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const repeatable = new Map<string, string[]>();
  const positionals: string[] = [];
  let skipNext = false;
  let positionalOnly = false;
  for (const [index, arg] of args.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (positionalOnly) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (spec.booleans.includes(name)) {
        flags.add(name);
      } else if (spec.values.includes(name) || (spec.repeatables ?? []).includes(name)) {
        const value = args[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new AgCliError("invalid_usage", `--${name} expects a value`);
        }
        if (spec.values.includes(name)) {
          values.set(name, value);
        } else {
          const existing = repeatable.get(name) ?? [];
          existing.push(value);
          repeatable.set(name, existing);
        }
        skipNext = true;
      } else {
        throw new AgCliError("invalid_usage", `unknown option --${name}`);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, values, repeatable, positionals };
}

export async function runCli(argv: string[], context: CliContext): Promise<number> {
  const command = argv[0];
  const args = argv.slice(1);
  try {
    if (command === "--help" || command === "help") {
      emitText(context.stdout, USAGE);
      return 0;
    }
    if (command === "--version" || command === "-v" || command === "-V" || command === "version") {
      emitText(context.stdout, PACKAGE_VERSION);
      return 0;
    }
    if (command === "--skill" || command === "skill") {
      emitText(context.stdout, skillManual());
      return 0;
    }
    if (command === "schema") {
      emitJson(context.stdout, CLI_SCHEMA);
      return 0;
    }
    if (command === undefined) {
      const mode = resolveMode({
        json: argv.includes("--json"),
        tty: context.stdout.isTTY === true,
        pipedIsJson: true,
      });
      if (mode === "json") {
        emitError(
          context.stderr,
          new AgCliError("invalid_usage", "missing command", { hint: "Run ag-cli --help." }),
          "json",
        );
      } else {
        emitText(context.stderr, USAGE);
      }
      return 2;
    }
    if (args.includes("--help") || args.includes("-h")) {
      const separator = args.indexOf("--");
      const flagArgs = separator === -1 ? args : args.slice(0, separator);
      if (flagArgs.includes("--help") || flagArgs.includes("-h")) {
        emitText(
          context.stdout,
          COMMAND_HELP[command] ??
            `Usage: ag-cli ${command} [options]\n\nRun ag-cli --help for the full command list.`,
        );
        return 0;
      }
    }
    if (command === "status" || command === "doctor") {
      return await runStatusCommand(args, context);
    }
    if (command === "projects") {
      return await runProjectsCommand(args, context);
    }
    if (command === "models") {
      return await runModelsCommand(args, context);
    }
    if (command === "templates") {
      return await runTemplatesCommand(args, context);
    }
    if (command === "update") {
      return await runUpdateCommand(args, context);
    }
    if (command === "ls") {
      return await runLsCommand(args, context);
    }
    if (command === "get") {
      return await runGetCommand(args, context);
    }
    if (command === "read") {
      return await runReadCommand(args, context);
    }
    if (command === "run") {
      return await runRunCommand(args, context);
    }
    if (command === "send") {
      return await runSendCommand(args, context);
    }
    if (command === "label") {
      return await runLabelCommand(args, context);
    }
    if (command === "wait") {
      return await runWaitCommand(args, context);
    }
    if (command === "events") {
      return await runEventsCommand(args, context);
    }
    if (command === "interrupt" || command === "kill" || command === "rm") {
      return await runControlCommand(command, args, context);
    }
    if (command === "archive") {
      return await runArchiveCommand(args, context);
    }
    if (command === "search") {
      return await runSearchCommand(args, context);
    }
    throw new AgCliError("invalid_usage", `unknown command ${command}`, {
      hint: "Run ag-cli --help.",
    });
  } catch (error) {
    const mode = resolveMode({
      json: argv.includes("--json"),
      tty: context.stdout.isTTY === true,
      pipedIsJson: true,
    });
    emitError(context.stderr, error, mode);
    return error instanceof AgCliError ? error.exitCode : 1;
  }
}
