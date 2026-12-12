import { resolvePaths } from "../../infra/paths";
import { StateStore } from "../../infra/state-store";
import {
  isConversationArchived,
  openSummariesReader,
  resolveConversationDataDir,
} from "../../infra/summaries-reader";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, renderTable, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";

export interface SearchRow {
  conversationId: string;
  shortId: string | null;
  name: string | null;
  title: string;
  project: string;
  archived: boolean;
  stepCount: number;
  updated: string;
  score: number;
  snippet: string;
}

export async function runSearchCommand(
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, {
    booleans: ["json", "raw", "include-archived"],
    values: ["limit"],
  });
  const query = flags.positionals.join(" ").trim();
  if (query.length === 0) {
    throw new AgCliError("invalid_usage", "search requires a query", {
      hint: "Usage: ag-cli search <query> [--limit <n>] [--include-archived] [--raw] [--json]",
    });
  }
  const limitRaw = flags.values.get("limit");
  const limit = parsePositiveLimit(limitRaw, 20);
  const includeArchived = flags.flags.has("include-archived");
  const paths = resolvePaths(context.env);
  const reader = openSummariesReader(paths.summariesDbPath);
  const store = StateStore.open(paths.stateDbPath);
  try {
    const hits =
      reader === null
        ? []
        : reader.searchConversations({
            query,
            raw: flags.flags.has("raw"),
            limit: includeArchived ? limit : Math.min(limit * 2, 100),
            includeArchived,
          });
    const managedMap = new Map(
      (store?.listManaged() ?? []).map((row) => [row.conversationId, row]),
    );
    const rowsOut: SearchRow[] = [];
    for (const hit of hits) {
      const summary = reader?.getConversation(hit.conversationId);
      const dataDir = resolveConversationDataDir(paths.antigravityDir, hit.conversationId, summary);
      const archived = hit.archived || isConversationArchived(dataDir, hit.conversationId);
      if (!includeArchived && archived) {
        continue;
      }
      const managed = managedMap.get(hit.conversationId);
      rowsOut.push({
        conversationId: hit.conversationId,
        shortId: managed === undefined ? null : `c${managed.shortId}`,
        name: managed?.name ?? null,
        title: hit.title,
        project: hit.project,
        archived,
        stepCount: hit.stepCount,
        updated: hit.updated,
        score: hit.score,
        snippet: hit.snippet,
      });
      if (rowsOut.length >= limit) {
        break;
      }
    }

    const mode = resolveMode({
      json: flags.flags.has("json"),
      tty: context.stdout.isTTY === true,
      pipedIsJson: true,
    });
    if (mode === "json") {
      emitJson(context.stdout, rowsOut);
    } else {
      emitText(
        context.stdout,
        renderTable(
          ["SHORT", "ID", "TITLE", "UPDATED", "SNIPPET"],
          rowsOut.map((row) => [
            row.shortId ?? "-",
            row.conversationId.slice(0, 8),
            row.title.slice(0, 32),
            row.updated.slice(0, 19),
            row.snippet.slice(0, 60),
          ]),
        ),
      );
    }
    return 0;
  } finally {
    reader?.close();
    store?.close();
  }
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new AgCliError("invalid_usage", `--limit expects a positive integer, got ${raw}`);
  }
  return value;
}
