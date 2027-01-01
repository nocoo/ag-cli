import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { AgCliError } from "../types/protocol";

export interface ConversationSummaryRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  step_count: number;
  last_modified_time: string | null;
  workspace_uris: string | null;
  status: string;
  source: string | null;
  project_id: string | null;
  parent_conversation_id: string | null;
  nesting_depth: number;
  not_fully_idle: number;
  killed: number;
  last_user_input_step_index: number | null;
  app_data_dir: string | null;
}

export interface BrainArtifact {
  name: string;
  path: string;
  bytes: number;
  modifiedAt: string;
}

export interface SearchHit {
  conversationId: string;
  title: string;
  project: string;
  archived: boolean;
  stepCount: number;
  updated: string;
  score: number;
  snippet: string;
}

export function buildFtsQuery(query: string, raw: boolean): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new AgCliError("invalid_usage", "search query must not be empty");
  }
  if (raw) {
    return trimmed;
  }
  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0);
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" ");
}

type RawRow = Record<string, unknown>;

function toRow(raw: RawRow): ConversationSummaryRow {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    conversation_id: String(raw.conversation_id),
    title: text(raw.title),
    preview: text(raw.preview),
    step_count: Number(raw.step_count),
    last_modified_time: text(raw.last_modified_time),
    workspace_uris: text(raw.workspace_uris),
    status: String(raw.status),
    source: text(raw.source),
    project_id: text(raw.project_id),
    parent_conversation_id: text(raw.parent_conversation_id),
    nesting_depth: Number(raw.nesting_depth),
    not_fully_idle: Number(raw.not_fully_idle),
    killed: Number(raw.killed),
    last_user_input_step_index:
      raw.last_user_input_step_index === null || raw.last_user_input_step_index === undefined
        ? null
        : Number(raw.last_user_input_step_index),
    app_data_dir: text(raw.app_data_dir),
  };
}

export class SummariesReader {
  private constructor(private readonly db: DatabaseSync) {}

  static open(dbPath: string, options?: { waitForTable: boolean }): SummariesReader | null {
    if (!existsSync(dbPath)) {
      return null;
    }
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA query_only = ON;");
      db.exec("PRAGMA busy_timeout = 3000;");
      const reader = new SummariesReader(db);
      // A new file can be visible before the schema transaction commits.
      if (!options?.waitForTable || reader.hasTable("conversation_summaries")) {
        return reader;
      }
    } catch (error) {
      db.close();
      throw error;
    }
    db.close();
    return null;
  }

  listConversations(): ConversationSummaryRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC, conversation_id DESC",
      )
      .all() as unknown as RawRow[];
    return rows.map(toRow);
  }

  getConversation(conversationId: string): ConversationSummaryRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?")
      .get(conversationId) as unknown as RawRow | undefined;
    return row === undefined ? undefined : toRow(row);
  }

  queryOnlyEnabled(): boolean {
    const row = this.db.prepare("PRAGMA query_only").get() as { query_only?: number } | undefined;
    return row?.query_only === 1;
  }

  private hasTable(name: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
  }

  hasSearchIndex(): boolean {
    return this.hasTable("conversations_fts");
  }

  searchConversations(options: {
    query: string;
    raw?: boolean;
    limit?: number;
    includeArchived?: boolean;
  }): SearchHit[] {
    if (!this.hasSearchIndex()) {
      return [];
    }
    const ftsQuery = buildFtsQuery(options.query, options.raw === true);
    const limit = Math.max(1, options.limit ?? 20);
    const fetchLimit = Math.min(Math.max(limit * 5, 50), 200);
    const includeArchived = options.includeArchived === true ? 1 : 0;
    let rows: RawRow[];
    try {
      rows = this.db
        .prepare(
          `SELECT
             f.conversation_id,
             COALESCE(NULLIF(f.title, ''), s.title, '') AS title,
             COALESCE(NULLIF(f.project, ''), s.project_id, '') AS project,
             f.archived,
             COALESCE(NULLIF(s.last_modified_time, ''), CAST(f.last_modified_time AS TEXT), '') AS last_modified_time,
             COALESCE(s.step_count, f.step_count, 0) AS step_count,
             bm25(conversations_fts) AS rank,
             COALESCE(
               NULLIF(snippet(conversations_fts, 13, '[', ']', '...', 16), ''),
               NULLIF(snippet(conversations_fts, 14, '[', ']', '...', 16), ''),
               NULLIF(snippet(conversations_fts, 10, '[', ']', '...', 16), ''),
               ''
             ) AS snippet
           FROM conversations_fts f
           LEFT JOIN conversation_summaries s ON s.conversation_id = f.conversation_id
           WHERE conversations_fts MATCH ?
             AND (? = 1 OR f.archived = 0)
           ORDER BY rank ASC, last_modified_time DESC
           LIMIT ?`,
        )
        .all(ftsQuery, includeArchived, fetchLimit) as unknown as RawRow[];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AgCliError("invalid_usage", `invalid search query: ${message}`, {
        hint: "Omit --raw to auto-escape punctuation like hyphens, or fix FTS5 syntax.",
      });
    }
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const row of rows) {
      const conversationId = String(row.conversation_id);
      if (seen.has(conversationId)) {
        continue;
      }
      seen.add(conversationId);
      hits.push({
        conversationId,
        title: typeof row.title === "string" ? row.title : "",
        project: typeof row.project === "string" ? row.project : "",
        archived: Number(row.archived) === 1,
        stepCount: Number(row.step_count ?? 0),
        updated: typeof row.last_modified_time === "string" ? row.last_modified_time : "",
        score: Number(row.rank ?? 0),
        snippet: typeof row.snippet === "string" ? row.snippet.replace(/\s+/g, " ").trim() : "",
      });
      if (hits.length >= limit) {
        break;
      }
    }
    return hits;
  }

  close(): void {
    this.db.close();
  }
}

export function openSummariesReader(
  dbPath: string,
  options?: { waitForTable: boolean },
): SummariesReader | null {
  return SummariesReader.open(dbPath, options);
}

const SAFE_DIR_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const ARCHIVED_PBTXT_RE = /\barchived\s*:\s*true\b/;

export function resolveConversationDataDir(
  antigravityDir: string,
  conversationId: string,
  summary?: Pick<ConversationSummaryRow, "source" | "app_data_dir">,
): string {
  if (existsSync(join(antigravityDir, "brain", conversationId))) {
    return antigravityDir;
  }
  const explicit = summary?.app_data_dir?.trim() ?? "";
  const candidate =
    explicit.length > 0
      ? explicit
      : summary?.source === "CORTEX_TRAJECTORY_SOURCE_CLI"
        ? "antigravity-cli"
        : "";
  if (
    candidate.length > 0 &&
    candidate !== "." &&
    candidate !== ".." &&
    SAFE_DIR_SEGMENT_RE.test(candidate)
  ) {
    const siblingDir = join(dirname(antigravityDir), candidate);
    if (existsSync(join(siblingDir, "brain", conversationId))) {
      return siblingDir;
    }
  }
  return antigravityDir;
}

export function isConversationArchived(dataDir: string, conversationId: string): boolean {
  const annotationPath = join(dataDir, "annotations", `${conversationId}.pbtxt`);
  if (!existsSync(annotationPath)) {
    return false;
  }
  try {
    return ARCHIVED_PBTXT_RE.test(readFileSync(annotationPath, "utf8"));
  } catch {
    return false;
  }
}

export function listBrainArtifacts(brainDir: string, conversationId: string): BrainArtifact[] {
  const conversationDir = join(brainDir, conversationId);
  if (!existsSync(conversationDir)) {
    return [];
  }
  return readdirSync(conversationDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".metadata.json"))
    .map((entry) => {
      const path = join(conversationDir, entry.name);
      const stats = statSync(path);
      return {
        name: entry.name,
        path,
        bytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
