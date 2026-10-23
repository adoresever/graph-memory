/**
 * graph-memory — 组装 + 消息修复测试
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type DatabaseSyncInstance } from "../src/store/sqlite.ts";
import { openDb } from "../src/store/db.ts";
import { createTestDb, insertNode, insertEdge } from "./helpers.ts";
import { assembleContext, buildSystemPromptAddition } from "../src/format/assemble.ts";
import { findById, saveMessageOnce, upsertNode, upsertTurnMemory } from "../src/store/store.ts";
import type { GmNode, GmEdge } from "../src/types.ts";

let db: DatabaseSyncInstance;

beforeEach(() => { db = createTestDb(); });
afterEach(() => { db.close(); });

// ═══════════════════════════════════════════════════════════════
// buildSystemPromptAddition
// ═══════════════════════════════════════════════════════════════

describe("buildSystemPromptAddition", () => {
  it("空节点返回空字符串", () => {
    const result = buildSystemPromptAddition({ hasMemory: false });
    expect(result).toBe("");
  });

  it("有节点返回引导文字", () => {
    const result = buildSystemPromptAddition({
      hasMemory: true,
    });

    expect(result).toContain("Graph Memory");
    expect(result).toContain("retrieved for the current user question");
  });

  it("引导词不随节点或边数量改变，便于宿主缓存", () => {
    const result = buildSystemPromptAddition({
      hasMemory: true,
    });

    const small = buildSystemPromptAddition({
      hasMemory: true,
    });
    expect(result).toBe(small);
  });
});

// ═══════════════════════════════════════════════════════════════
// assembleContext
// ═══════════════════════════════════════════════════════════════

describe("assembleContext", () => {
  it("有节点时生成 XML", () => {
    const id = insertNode(db, { name: "test-skill", type: "SKILL", content: "## test\nsome content" });
    const node = findById(db, id)!;

    const { xml, systemPrompt } = assembleContext(db, {
      recalledNodes: [node],
      recalledEdges: [],
    });

    expect(xml).toContain("<knowledge_graph>");
    expect(xml).toContain('name="test-skill"');
    expect(xml).toContain("</knowledge_graph>");
    expect(systemPrompt).toContain("Graph Memory");
  });

  it("renders evidence-backed temporal meaning into recalled context", () => {
    const node = upsertNode(db, {
      type: "EVENT",
      name: "release-port",
      description: "当前发布端口",
      content: "正式端口为 9090",
      temporal: { validFrom: "2026-09-10", state: "current" },
    }, "session-a").node;

    const { xml } = assembleContext(db, {
      recalledNodes: [node], recalledEdges: [],
    });

    expect(xml).toContain('validFrom="2026-09-10"');
    expect(xml).toContain('state="current"');
  });

  it("空节点返回 null", () => {
    const { xml, systemPrompt } = assembleContext(db, {
      recalledNodes: [],
      recalledEdges: [],
    });

    expect(xml).toBeNull();
    expect(systemPrompt).toBe("");
  });

  it("recalled 节点标记 source=recalled", () => {
    const id = insertNode(db, { name: "recalled-skill", type: "SKILL" });
    const node = findById(db, id)!;

    const { xml } = assembleContext(db, {
      recalledNodes: [node],
      recalledEdges: [],
    });

    expect(xml).toContain('source="recalled"');
  });

  it("不按字符猜测 Token，也不截断召回器已经选中的节点", () => {
    const nodes: GmNode[] = [];
    for (let i = 0; i < 20; i++) {
      const id = insertNode(db, {
        name: `skill-${i}`,
        content: "x".repeat(5000), // 每个节点 5000 字符
      });
      nodes.push(findById(db, id)!);
    }

    const { xml } = assembleContext(db, {
      recalledNodes: nodes,
      recalledEdges: [],
    });

    expect(xml).not.toBeNull();
    const matches = xml!.match(/name="skill-/g) ?? [];
    expect(matches).toHaveLength(20);
    expect(xml).toContain("x".repeat(5000));
  });

  it("preserves query relevance order for recalled nodes", () => {
    const answer = findById(db, insertNode(db, {
      name: "exact-final-answer", type: "EVENT", description: "exact query match", content: "FINAL=" + "a".repeat(300),
    }))!;
    const genericSkill = findById(db, insertNode(db, {
      name: "generic-skill", type: "SKILL", description: "generic", content: "SKILL=" + "b".repeat(300),
    }))!;

    const { xml } = assembleContext(db, {
      recalledNodes: [answer, genericSkill], recalledEdges: [],
    });

    expect(xml).toContain('name="exact-final-answer"');
    expect(xml!.indexOf('name="exact-final-answer"')).toBeLessThan(xml!.indexOf('name="generic-skill"'));
  });

  it("多个节点引用同一批原文时只注入一次证据", () => {
    saveMessageOnce(db, "m-user", "session-a", 1, "user", { content: "唯一用户事实" });
    saveMessageOnce(db, "m-assistant", "session-a", 2, "assistant", { content: "唯一助手确认" });
    const sources = [
      { messageId: "m-user", turnIndex: 1 },
      { messageId: "m-assistant", turnIndex: 2 },
    ];
    const first = upsertNode(db, {
      type: "EVENT", name: "shared-event", description: "shared", content: "fact",
    }, "session-a", sources).node;
    const second = upsertNode(db, {
      type: "TASK", name: "shared-task", description: "shared", content: "task",
    }, "session-a", sources).node;

    const { episodicXml } = assembleContext(db, {
      recalledNodes: [first, second], recalledEdges: [],
    });

    expect(episodicXml.match(/唯一用户事实/g)).toHaveLength(1);
    expect(episodicXml.match(/唯一助手确认/g)).toHaveLength(1);
    expect(episodicXml.match(/<trace /g)).toHaveLength(1);
  });
});

describe("disk-backed evidence scope for shared nodes", () => {
  function withSharedNode(check: (fixture: {
    database: DatabaseSyncInstance;
    node: GmNode;
    memories: ReturnType<typeof upsertTurnMemory>[];
  }) => void) {
    const directory = mkdtempSync(join(tmpdir(), "gm-assemble-evidence-"));
    const database = openDb(join(directory, "memory.db"));
    try {
      const memories: ReturnType<typeof upsertTurnMemory>[] = [];
      let node!: GmNode;
      for (const project of [1, 5]) {
        const sessionId = `project-${project}`;
        const sources = ["user", "assistant"].map(role => {
          const messageId = `${sessionId}:${role}`;
          const text = role === "user" ? `项目${project}的问题` : `项目${project}的完整回答`;
          saveMessageOnce(database, messageId, sessionId, 1, role, text);
          return { messageId, turnIndex: 1 };
        });
        node = upsertNode(database, {
          name: "shared-deployment", type: "SKILL", description: "共享部署说明", content: "共享部署说明",
          operation: memories.length ? "confirm" : "create",
        }, sessionId, sources).node;
        memories.push(upsertTurnMemory(database, {
          sessionId, summary: `项目${project}部署完成`, outcome: "completed", sources,
        }));
      }
      check({ database, node, memories });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("keeps a shared node from adding evidence outside the selected turn memory", () => {
    withSharedNode(({ database, node, memories }) => {
      const { episodicXml } = assembleContext(database, {
        recalledNodes: [node], recalledEdges: [], recalledMemories: [memories[0]],
      });
      expect(episodicXml).toContain("项目1的问题");
      expect(episodicXml).toContain("项目1的完整回答");
      expect(episodicXml).not.toContain("项目5");
    });
  });

  it("preserves both complete Q/A pairs when both turn memories were selected", () => {
    withSharedNode(({ database, node, memories }) => {
      const { episodicXml } = assembleContext(database, {
        recalledNodes: [node], recalledEdges: [], recalledMemories: memories,
      });
      for (const project of [1, 5]) {
        expect(episodicXml.match(new RegExp(`项目${project}的问题`, "g"))).toHaveLength(1);
        expect(episodicXml.match(new RegExp(`项目${project}的完整回答`, "g"))).toHaveLength(1);
      }
    });
  });

  it("keeps legacy node evidence available when no turn memory was selected", () => {
    withSharedNode(({ database, node }) => {
      const { episodicXml } = assembleContext(database, {
        recalledNodes: [node], recalledEdges: [],
      });
      for (const project of [1, 5]) {
        expect(episodicXml).toContain(`项目${project}的问题`);
        expect(episodicXml).toContain(`项目${project}的完整回答`);
      }
    });
  });
});
