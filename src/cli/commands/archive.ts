import { resolveTarget } from "../../domain/target-resolver";
import { AgentApiClient } from "../../infra/agentapi-client";
import { resolvePaths } from "../../infra/paths";
import { StateStore } from "../../infra/state-store";
import { openSummariesReader } from "../../infra/summaries-reader";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";
import { buildTargetRegistry, currentCallerId } from "./registry";

export async function runArchiveCommand(
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, {
    booleans: ["json", "unarchive"],
    values: [],
  });
  if (flags.positionals.length !== 1) {
    throw new AgCliError("invalid_usage", "archive requires exactly one target");
  }
  const target = flags.positionals[0] as string;
  const archived = !flags.flags.has("unarchive");
  const paths = resolvePaths(context.env);
  const store = StateStore.open(paths.stateDbPath);
  const reader = openSummariesReader(paths.summariesDbPath);
  try {
    const resolved = resolveTarget(target, buildTargetRegistry(paths, reader, store), {
      callerId: currentCallerId(context.env),
      includeTerminated: true,
    });
    const client = await AgentApiClient.connect({
      antigravityDir: paths.antigravityDir,
      agentapiBin: paths.agentapiBin,
      baseEnv: context.env,
    });
    await client.updateConversationAnnotations(resolved.conversationId, { archived });
    const row = store?.findByConversationId(resolved.conversationId);
    const payload = {
      conversationId: resolved.conversationId,
      shortId: row === undefined ? null : `c${row.shortId}`,
      name: row?.name ?? row?.lastName ?? null,
      archived,
    };
    const mode = resolveMode({
      json: flags.flags.has("json"),
      tty: context.stdout.isTTY === true,
      pipedIsJson: true,
    });
    if (mode === "json") {
      emitJson(context.stdout, payload);
    } else {
      emitText(
        context.stdout,
        `${archived ? "archived" : "unarchived"} ${payload.shortId ?? payload.conversationId.slice(0, 8)}${payload.name === null ? "" : ` (${payload.name})`}`,
      );
    }
    return 0;
  } finally {
    reader?.close();
    store?.close();
  }
}
