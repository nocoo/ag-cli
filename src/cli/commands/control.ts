import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { resolveTarget } from "../../domain/target-resolver";
import { assertUuid } from "../../domain/validation";
import { AgentApiClient } from "../../infra/agentapi-client";
import { assertInside } from "../../infra/path-safety";
import { resolvePaths } from "../../infra/paths";
import { StateStore } from "../../infra/state-store";
import { openSummariesReader } from "../../infra/summaries-reader";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";
import { buildTargetRegistry, currentCallerId } from "./registry";

export type ControlVerb = "interrupt" | "kill" | "rm";

export async function runControlCommand(
  verb: ControlVerb,
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, {
    booleans: ["json", "purge-brain", "delete"],
    values: [],
  });
  if (flags.positionals.length !== 1) {
    throw new AgCliError("invalid_usage", `${verb} requires exactly one target`);
  }
  const target = flags.positionals[0] as string;

  const paths = resolvePaths(context.env);
  const store = StateStore.open(paths.stateDbPath, { create: true });
  const reader = openSummariesReader(paths.summariesDbPath);
  try {
    const resolved = resolveTarget(target, buildTargetRegistry(paths, reader, store), {
      callerId: currentCallerId(context.env),
      includeTerminated: verb === "rm",
    });
    const conversationId = resolved.conversationId;

    if (verb === "interrupt") {
      const client = await AgentApiClient.connect({
        antigravityDir: paths.antigravityDir,
        agentapiBin: paths.agentapiBin,
        baseEnv: context.env,
      });
      await client.cancelCascadeInvocation(conversationId);
      const shortId = store.findByConversationId(conversationId)?.shortId;
      emitControlResult(context, flags.flags.has("json"), {
        conversationId,
        shortId: shortId === undefined ? null : `c${shortId}`,
        interrupted: true,
      });
      return 0;
    }

    if (verb === "kill") {
      const row = store.ensureConversation(conversationId);
      try {
        const client = await AgentApiClient.connect({
          antigravityDir: paths.antigravityDir,
          agentapiBin: paths.agentapiBin,
          baseEnv: context.env,
        });
        await client.cancelCascadeInvocation(conversationId);
      } catch {
        // best-effort cancel: the state transition below is the source of truth
      }
      store.markTerminated(conversationId);
      emitControlResult(context, flags.flags.has("json"), {
        conversationId,
        shortId: `c${row.shortId}`,
        terminated: true,
      });
      return 0;
    }

    assertUuid(conversationId);
    const deleteUpstream = flags.flags.has("delete");
    const row = store.findByConversationId(conversationId);
    if (row === undefined && !deleteUpstream) {
      throw new AgCliError("not_found", `conversation ${conversationId} is not managed by ag-cli`, {
        hint: "Only ag-cli-registered conversations can be removed, or pass --delete to delete the upstream conversation.",
      });
    }
    const brainTarget = join(paths.brainDir, conversationId);
    if (flags.flags.has("purge-brain") && existsSync(brainTarget)) {
      assertInside(paths.brainDir, brainTarget, {
        hint: "Brain artifacts must stay inside the brain root.",
      });
    }
    if (deleteUpstream) {
      const client = await AgentApiClient.connect({
        antigravityDir: paths.antigravityDir,
        agentapiBin: paths.agentapiBin,
        baseEnv: context.env,
      });
      await client.deleteConversation(conversationId);
    }
    const removed = row !== undefined;
    if (removed) {
      store.removeConversation(conversationId);
    }
    let purgedBrain = false;
    if (flags.flags.has("purge-brain")) {
      rmSync(brainTarget, { recursive: true, force: true });
      purgedBrain = true;
    }
    emitControlResult(context, flags.flags.has("json"), {
      conversationId,
      shortId: row === undefined ? null : `c${row.shortId}`,
      removed,
      purgedBrain,
      ...(deleteUpstream ? { deleted: true } : {}),
    });
    return 0;
  } finally {
    reader?.close();
    store.close();
  }
}

function emitControlResult(
  context: { stdout: StreamLike },
  json: boolean,
  payload: Record<string, unknown>,
): void {
  const mode = resolveMode({ json, tty: context.stdout.isTTY === true, pipedIsJson: true });
  if (mode === "json") {
    emitJson(context.stdout, payload);
    return;
  }
  const text = Object.entries(payload)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join("\n");
  emitText(context.stdout, text);
}
