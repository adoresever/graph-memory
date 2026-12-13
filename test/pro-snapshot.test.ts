import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.ts";
import {
  replaceNavigationTriples,
  saveMessageOnce,
  upsertEdge,
  upsertNode,
  upsertTurnMemory,
} from "../src/store/store.ts";
import { SqliteGraphSnapshotStore } from "../pro/sqlite.ts";
import type { GraphNodeId, NavigationTermId } from "../pro/types.ts";

const cleanup: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "graph-memory-pro-"));
  cleanup.push(dir);
  return join(dir, "memory.db");
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SQLite Pro snapshot store", () => {
  it("returns a bounded projection without session identifiers or node content", () => {
    const dbPath = fixture();
    const db = openDb(dbPath);
    const task = upsertNode(db, {
      type: "TASK",
      name: "ship-dsh-plugin",
      description: "Ship a native DSH plugin",
      content: "private implementation notes",
    }, "dsh:session-secret").node;
    const skill = upsertNode(db, {
      type: "SKILL",
      name: "plugin-install",
      description: "Install a DSH bundle",
      content: "private command history",
    }, "dsh:session-secret").node;
    upsertEdge(db, {
      fromId: task.id,
      toId: skill.id,
      type: "USED_SKILL",
      instruction: "Use the installer",
      sessionId: "dsh:session-secret",
    });
    db.close();

    const store = new SqliteGraphSnapshotStore({
      dbPath,
      defaultNodeLimit: 1,
      detailContentLimit: 8,
    });
    const first = store.getSnapshot();
    expect(first.nodes).toHaveLength(1);
    expect(first.truncated.nodes).toBe(true);
    expect(first.totals).toEqual({ nodes: 2, edges: 1 });
    expect(JSON.stringify(first)).not.toContain("session-secret");
    expect(JSON.stringify(first)).not.toContain("private implementation notes");

    const complete = store.getSnapshot({ maxNodes: 2 });
    expect(complete.nodes).toHaveLength(2);
    expect(complete.edges).toHaveLength(1);
    expect(store.getNodeDetail(task.id as GraphNodeId)).toMatchObject({
      content: "private ",
      contentTruncated: true,
    });
    store.close();
  });

  it("validates limits and node types at the persisted-data boundary", () => {
    const store = new SqliteGraphSnapshotStore({ dbPath: fixture(), maxNodeLimit: 10 });
    expect(() => store.getSnapshot({ maxNodes: 11 })).toThrow(/maxNodes/);
    expect(() => store.getSnapshot({ nodeTypes: ["OTHER" as never] })).toThrow(/nodeTypes/);
    expect(() => store.getNavigationSnapshot({ maxNodes: 11 })).toThrow(/maxNodes/);
    store.close();
    expect(() => store.getSnapshot()).toThrow(/closed/);
    expect(() => store.getNavigationSnapshot()).toThrow(/closed/);
  });

  it("projects the live SPO navigation graph with zero legacy nodes (Issue #121)", () => {
    const dbPath = fixture();
    const db = openDb(dbPath);
    saveMessageOnce(db, "u1", "dsh:secret-session", 1, "user", "把品牌模板改成深海蓝");
    saveMessageOnce(db, "a1", "dsh:secret-session", 1, "assistant", "品牌模板主题色已调整为深海蓝");
    const mem1 = upsertTurnMemory(db, {
      sessionId: "dsh:secret-session",
      summary: "品牌模板主题色已调整为深海蓝。",
      outcome: "completed",
      sources: [
        { messageId: "u1", turnIndex: 1 },
        { messageId: "a1", turnIndex: 1 },
      ],
    });
    replaceNavigationTriples(db, mem1, [
      { subject: "品牌模板", predicate: "主题色", object: "深海蓝" },
    ]);

    saveMessageOnce(db, "u2", "dsh:other-session", 1, "user", "季度汇报 PPT 用哪个模板？");
    saveMessageOnce(db, "a2", "dsh:other-session", 1, "assistant", "季度汇报 PPT 使用品牌模板");
    const mem2 = upsertTurnMemory(db, {
      sessionId: "dsh:other-session",
      summary: "季度汇报 PPT 使用品牌模板。",
      outcome: "completed",
      sources: [
        { messageId: "u2", turnIndex: 1 },
        { messageId: "a2", turnIndex: 1 },
      ],
    });
    replaceNavigationTriples(db, mem2, [
      { subject: "季度汇报 PPT", predicate: "使用", object: "品牌模板" },
    ]);
    db.close();

    const store = new SqliteGraphSnapshotStore({ dbPath, detailContentLimit: 100 });
    // Legacy concept snapshot is empty, while navigation snapshot has the full live graph
    expect(store.getSnapshot().totals).toEqual({ nodes: 0, edges: 0 });

    const nav = store.getNavigationSnapshot();
    expect(nav.totals).toEqual({ terms: 3, triples: 2, turnMemories: 2 });
    expect(nav.nodes).toHaveLength(3);
    expect(nav.edges).toHaveLength(2);
    expect(nav.edges.map(e => e.predicate)).toEqual(expect.arrayContaining(["主题色", "使用"]));
    // Overview must never leak raw session identifiers or message bodies
    expect(JSON.stringify(nav)).not.toContain("secret-session");
    expect(JSON.stringify(nav)).not.toContain("把品牌模板改成深海蓝");

    // Query expands 1-hop neighbors so the filtered view stays connected
    const filtered = store.getNavigationSnapshot({ query: "深海蓝" });
    expect(filtered.nodes.map(n => n.displayText)).toEqual(expect.arrayContaining(["深海蓝", "品牌模板"]));
    expect(filtered.edges).toHaveLength(1);

    // Selecting one term loads linked triples, turn summaries, and bounded Q/A provenance
    const hub = nav.nodes.find(n => n.displayText === "品牌模板")!;
    const detail = store.getNavigationTermDetail(hub.id as NavigationTermId);
    expect(detail).not.toBeNull();
    expect(detail!.memoryCount).toBe(2);
    expect(detail!.triples).toHaveLength(2);
    expect(detail!.memories.map(m => m.summary)).toEqual(expect.arrayContaining([
      "品牌模板主题色已调整为深海蓝。",
      "季度汇报 PPT 使用品牌模板。",
    ]));
    expect(detail!.memories.flatMap(m => m.sources.map(s => s.text))).toContain("把品牌模板改成深海蓝");
    store.close();
  });
});
