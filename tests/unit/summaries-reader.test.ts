import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildFtsQuery,
  isConversationArchived,
  listBrainArtifacts,
  openSummariesReader,
  resolveConversationDataDir,
} from "../../src/infra/summaries-reader";
import { createSandbox, initSummariesDb, type Sandbox } from "../helpers/sandbox";

const active: Sandbox[] = [];

function sandbox(): Sandbox {
  const created = createSandbox("ag-cli-unit-summaries");
  active.push(created);
  return created;
}

afterEach(() => {
  for (const instance of active.splice(0)) {
    instance.cleanup();
  }
});

const UUID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("openSummariesReader", () => {
  it("returns null when the database file is absent", () => {
    const instance = sandbox();
    expect(openSummariesReader(instance.summariesDbPath)).toBeNull();
  });

  it("maps sparse rows with null columns safely", () => {
    const instance = sandbox();
    const writer = initSummariesDb(instance);
    writer.prepare("INSERT INTO conversation_summaries (conversation_id) VALUES (?)").run(UUID_A);
    writer.close();

    const reader = openSummariesReader(instance.summariesDbPath);
    expect(reader).not.toBeNull();
    try {
      const row = reader?.getConversation(UUID_A);
      expect(row).toMatchObject({
        conversation_id: UUID_A,
        title: null,
        preview: null,
        step_count: 0,
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 0,
        killed: 0,
        last_user_input_step_index: null,
      });
      expect(reader?.listConversations()).toHaveLength(1);
    } finally {
      reader?.close();
    }
  });

  it("maps fully populated rows faithfully", () => {
    const instance = sandbox();
    const writer = initSummariesDb(instance);
    writer
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_step_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        UUID_A,
        "full row",
        "preview text",
        42,
        "2026-11-14T03:00:00Z",
        JSON.stringify(["file:///tmp/repo"]),
        "CASCADE_RUN_STATUS_RUNNING",
        "e80ab9ca-b14a-4dc9-9c0c-e6a931f333e4",
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        2,
        1,
        1,
        17,
      );
    writer.close();

    const reader = openSummariesReader(instance.summariesDbPath);
    expect(reader).not.toBeNull();
    try {
      expect(reader?.getConversation(UUID_A)).toEqual({
        conversation_id: UUID_A,
        title: "full row",
        preview: "preview text",
        step_count: 42,
        last_modified_time: "2026-11-14T03:00:00Z",
        workspace_uris: JSON.stringify(["file:///tmp/repo"]),
        status: "CASCADE_RUN_STATUS_RUNNING",
        source: "",
        project_id: "e80ab9ca-b14a-4dc9-9c0c-e6a931f333e4",
        parent_conversation_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        nesting_depth: 2,
        not_fully_idle: 1,
        killed: 1,
        last_user_input_step_index: 17,
        app_data_dir: "",
      });
    } finally {
      reader?.close();
    }
  });
});

describe("listBrainArtifacts", () => {
  it("returns an empty array when the conversation brain dir is missing", () => {
    const instance = sandbox();
    expect(listBrainArtifacts(instance.brainDir, UUID_A)).toEqual([]);
  });

  it("ignores directories inside the conversation brain dir", () => {
    const instance = sandbox();
    const brain = join(instance.brainDir, UUID_A);
    mkdirSync(join(brain, "screens"), { recursive: true });
    writeFileSync(join(brain, "notes.md"), "notes");

    const artifacts = listBrainArtifacts(instance.brainDir, UUID_A);
    expect(artifacts.map((artifact) => artifact.name)).toEqual(["notes.md"]);
  });

  it("sorts artifacts by name regardless of creation order", () => {
    const instance = sandbox();
    const brain = join(instance.brainDir, UUID_A);
    mkdirSync(brain, { recursive: true });
    writeFileSync(join(brain, "zz-report.md"), "zz");
    writeFileSync(join(brain, "aa-report.md"), "aa");
    writeFileSync(join(brain, "mm-report.md"), "mm");
    writeFileSync(join(brain, "aa-report.md.metadata.json"), '{"userFacing":true}');

    expect(listBrainArtifacts(instance.brainDir, UUID_A).map((artifact) => artifact.name)).toEqual([
      "aa-report.md",
      "mm-report.md",
      "zz-report.md",
    ]);
  });
});

describe("multi app_data_dir & annotations", () => {
  it("resolves sibling antigravity-cli data dir when primary brain is missing", () => {
    const instance = sandbox();
    const siblingDir = join(instance.root, "antigravity-cli");
    mkdirSync(join(siblingDir, "brain", UUID_A), { recursive: true });

    expect(
      resolveConversationDataDir(instance.antigravityDir, UUID_A, {
        source: "CORTEX_TRAJECTORY_SOURCE_CLI",
        app_data_dir: "antigravity-cli",
      }),
    ).toBe(siblingDir);

    expect(
      resolveConversationDataDir(instance.antigravityDir, UUID_A, {
        source: "CORTEX_TRAJECTORY_SOURCE_CLI",
        app_data_dir: "",
      }),
    ).toBe(siblingDir);

    expect(
      resolveConversationDataDir(instance.antigravityDir, UUID_A, {
        source: "",
        app_data_dir: "../escape",
      }),
    ).toBe(instance.antigravityDir);
  });

  it("detects archived state from annotations pbtxt", () => {
    const instance = sandbox();
    expect(isConversationArchived(instance.antigravityDir, UUID_A)).toBe(false);
    mkdirSync(join(instance.antigravityDir, "annotations"), { recursive: true });
    writeFileSync(
      join(instance.antigravityDir, "annotations", `${UUID_A}.pbtxt`),
      'title:"Old"\narchived: true\n',
    );
    expect(isConversationArchived(instance.antigravityDir, UUID_A)).toBe(true);
  });
});

describe("FTS5 searchConversations", () => {
  const FTS_DDL = `
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title,
      workspace,
      project,
      user_body,
      agent_body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `;

  it("escapes punctuation by default and passes --raw verbatim", () => {
    expect(buildFtsQuery("ag-cli state", false)).toBe('"ag-cli" "state"');
    expect(buildFtsQuery('say "hi"', false)).toBe('"say" """hi"""');
    expect(buildFtsQuery("ag OR cli", true)).toBe("ag OR cli");
    expect(() => buildFtsQuery("   ", false)).toThrow(/must not be empty/);
  });

  it("returns empty results when conversations_fts is absent", () => {
    const instance = sandbox();
    const db = initSummariesDb(instance);
    db.close();
    const reader = openSummariesReader(instance.summariesDbPath);
    try {
      expect(reader?.hasSearchIndex()).toBe(false);
      expect(reader?.searchConversations({ query: "ag-cli" })).toEqual([]);
    } finally {
      reader?.close();
    }
  });

  it("deduplicates chunks, respects archived filter, and validates raw FTS syntax", () => {
    const UUID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const instance = sandbox();
    const db = initSummariesDb(instance);
    db.exec(FTS_DDL);
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, status) VALUES (?, ?, ?, ?, '[]', 'CASCADE_RUN_STATUS_IDLE')",
    ).run(UUID_A, "AG-CLI Audit", 10, "2026-12-12T04:00:00Z");
    const insertFts = db.prepare(
      "INSERT INTO conversations_fts (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body) VALUES (?, ?, 0, 5, ?, 10, ?, ?, '', '', ?, '', '', ?, ?)",
    );
    insertFts.run(
      UUID_A,
      0,
      BigInt("1797035445674820000"),
      BigInt("1797035445674820000"),
      0,
      "AG-CLI Audit",
      "audit ag-cli protocol",
      "found drift in state machine",
    );
    insertFts.run(
      UUID_A,
      1,
      "2026-12-12T04:00:00Z",
      "2026-12-12T04:00:00Z",
      0,
      "AG-CLI Audit",
      "second chunk ag-cli",
      "fixed ag-cli",
    );
    insertFts.run(
      UUID_B,
      0,
      "2026-12-11T04:00:00Z",
      "2026-12-11T04:00:00Z",
      1,
      "Archived AG-CLI",
      "old ag-cli note",
      "archived body",
    );
    db.close();

    const reader = openSummariesReader(instance.summariesDbPath);
    try {
      const activeHits = reader?.searchConversations({ query: "ag-cli" }) ?? [];
      expect(activeHits).toHaveLength(1);
      expect(activeHits[0]).toMatchObject({
        conversationId: UUID_A,
        title: "AG-CLI Audit",
        archived: false,
      });
      expect(activeHits[0]?.snippet).toContain("[ag-cli]");

      const allHits =
        reader?.searchConversations({ query: "ag-cli", includeArchived: true, limit: 5 }) ?? [];
      expect(allHits.map((h) => h.conversationId)).toEqual([UUID_A, UUID_B]);

      expect(() => reader?.searchConversations({ query: "ag-cli", raw: true })).toThrow(
        /invalid search query/,
      );
    } finally {
      reader?.close();
    }
  });
});
