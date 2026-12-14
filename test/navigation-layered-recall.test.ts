import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSyncInstance } from "../src/store/sqlite.ts";
import { apply as applyDsh } from "../dsh.ts";
import { assembleNavigationIndex } from "../src/format/assemble.ts";
import { detectNavigationCommunities } from "../src/graph/community.ts";
import { invalidateGraphCache } from "../src/graph/pagerank.ts";
import { Recaller } from "../src/recaller/recall.ts";
import {
  cleanNavigationTriples,
  containsTermWithBoundary,
  findNavigationSeedTermIds,
  listNavigationTopics,
  replaceNavigationTriples,
  saveMessageOnce,
  saveTurnVector,
  upsertTurnMemory,
} from "../src/store/store.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { createTestDb } from "./helpers.ts";

let db: DatabaseSyncInstance;
const tempDirs: string[] = [];

beforeEach(() => {
  db = createTestDb();
  invalidateGraphCache(db);
});

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function addTurn(
  sessionId: string,
  turn: number,
  user: string,
  assistant: string,
  summary: string,
  triples: Array<{ subject: string; predicate: string; object: string }>,
) {
  const userId = `${sessionId}:u-${turn}`;
  const assistantId = `${sessionId}:a-${turn}`;
  saveMessageOnce(db, userId, sessionId, turn, "user", user);
  saveMessageOnce(db, assistantId, sessionId, turn, "assistant", assistant);
  const memory = upsertTurnMemory(db, {
    sessionId,
    summary,
    outcome: "completed",
    sources: [
      { messageId: userId, turnIndex: turn },
      { messageId: assistantId, turnIndex: turn },
    ],
  });
  if (triples.length) {
    replaceNavigationTriples(db, memory, triples);
    invalidateGraphCache(db);
  }
  return memory;
}

describe("issue #124 boundary safety & ChaTV navigation hygiene", () => {
  it("enforces ASCII identifier and digit boundaries while keeping 2+ char CJK entities", () => {
    expect(containsTermWithBoundary("that is a different session", "diff")).toBe(false);
    expect(containsTermWithBoundary("fl_bash finished", "bash")).toBe(false);
    expect(containsTermWithBoundary("release port 9090", "90")).toBe(false);
    expect(containsTermWithBoundary("ok", "o")).toBe(false);

    expect(containsTermWithBoundary("使用diff对比两个版本", "diff")).toBe(true);
    expect(containsTermWithBoundary("run git-diff now", "diff")).toBe(true);
    expect(containsTermWithBoundary("release port 9090", "9090")).toBe(true);
    expect(containsTermWithBoundary("深海蓝是什么模板的主题色？", "深海蓝")).toBe(true);
    expect(containsTermWithBoundary("周会改到哪天？", "周会")).toBe(true);
  });

  it("blocks short acknowledgments and ASCII substrings from polluting auto-recall", async () => {
    addTurn(
      "dsh:vpn-session",
      1,
      "评估 homeline-residential-exit-skill",
      "基于 VPN Gate 公开节点，diff 工具显示改动较大。",
      "已评估 homeline-residential-exit-skill，判定基于 VPN Gate，并用 diff 核对了差异。",
      [
        { subject: "diff", predicate: "核对", object: "homeline-residential-exit-skill" },
        { subject: "token-refresh", predicate: "属于", object: "VPN Gate" },
      ],
    );
    detectNavigationCommunities(db);

    const recaller = new Recaller(db, { ...DEFAULT_CONFIG, recallMaxNodes: 4 });

    // Issue #124: "different" must not match "diff"
    const diffSub = await recaller.recall("that is a different session");
    expect(diffSub.turnMemories).toEqual([]);

    // Short acks must not reverse-match "token-refresh" or any term containing "好"
    expect((await recaller.recall("ok")).turnMemories).toEqual([]);
    expect((await recaller.recall("好")).turnMemories).toEqual([]);

    // Exact boundary-safe mention still recalls the real memory
    const realHit = await recaller.recall("帮我用 diff 看一下差异");
    expect(realHit.turnMemories).toHaveLength(1);
    expect(realHit.turnMemories[0]!.sessionId).toBe("dsh:vpn-session");

    // Explicit manual search supports boundary-safe reverse prefix lookup
    const manualSeeds = findNavigationSeedTermIds(db, "token", [], { allowReverseMatch: true });
    expect(manualSeeds).toHaveLength(1);
    expect(findNavigationSeedTermIds(db, "ok", [], { allowReverseMatch: true })).toEqual([]);
  });

  it("matches distinctive technical identifiers inside compound stored terms without embeddings", async () => {
    addTurn(
      "dsh:repo-eval",
      1,
      "评估 homeline-residential-exit-skill",
      "homeline-residential-exit-skill 仓库依赖 VPN Gate 公开节点，不建议直接上生产。",
      "评估结论：homeline-residential-exit-skill 仓库依赖 VPN Gate 公开节点且缺少出口白名单校验。",
      [
        { subject: "homeline-residential-exit-skill 仓库", predicate: "依赖", object: "VPN Gate 公开节点" },
        { subject: "OrderService 模块", predicate: "监听端口", object: "9090" },
      ],
    );
    detectNavigationCommunities(db);

    const recaller = new Recaller(db, { ...DEFAULT_CONFIG, recallMaxNodes: 4 });

    // Kebab-case identifier in query hits compound term even with no embedding provider
    const repoHit = await recaller.recall("homeline-residential-exit-skill 为什么不建议上生产？");
    expect(repoHit.turnMemories).toHaveLength(1);
    expect(repoHit.turnMemories[0]!.sessionId).toBe("dsh:repo-eval");

    // CamelCase identifier in query hits compound term even with no embedding provider
    const svcHit = await recaller.recall("OrderService 现在监听哪个端口？");
    expect(svcHit.turnMemories).toHaveLength(1);
    expect(svcHit.turnMemories[0]!.sessionId).toBe("dsh:repo-eval");

    // Plain English prose words still do NOT trigger identifier matching
    const plainMiss = await recaller.recall("that is a different session with repository issues");
    expect(plainMiss.turnMemories).toEqual([]);
  });

  it("cleans self-loops, meta-role hubs, duplicates, and caps triples per turn at 8", () => {
    const cleaned = cleanNavigationTriples([
      { subject: "用户", predicate: "提到", object: "Redis" },
      { subject: "system", predicate: "uses", object: "SQLite" },
      { subject: "Redis", predicate: "is", object: "redis" },
      { subject: "Redis", predicate: "端口", object: "6379" },
      { subject: "Redis", predicate: "端口", object: "6379" },
      ...Array.from({ length: 10 }, (_, idx) => ({
        subject: `Module${idx}`,
        predicate: "depends-on",
        object: `Dep${idx}`,
      })),
    ]);
    expect(cleaned).toHaveLength(8);
    expect(cleaned[0]).toEqual({ subject: "Redis", predicate: "端口", object: "6379" });
    expect(cleaned.some(t => t.subject === "用户" || t.subject === "system")).toBe(false);
  });

  it("dampens high-DF hubs below specific entity anchors in PPR", async () => {
    for (let i = 1; i <= 10; i += 1) {
      addTurn(
        `dsh:hub-${i}`,
        1,
        `检查模块 ${i}`,
        `模块 ${i} 已通过常规巡检`,
        `常规巡检覆盖了模块 ${i}。`,
        [{ subject: "常规巡检", predicate: "覆盖", object: `巡检模块${i}` }],
      );
    }
    const specific = addTurn(
      "dsh:specific",
      1,
      "修复支付回调签名",
      "StripeWebhook 已启用 HMAC-SHA256 验签",
      "StripeWebhook 已启用 HMAC-SHA256 验签，并通过常规巡检。",
      [
        { subject: "StripeWebhook", predicate: "启用", object: "HMAC-SHA256" },
        { subject: "常规巡检", predicate: "包含", object: "StripeWebhook" },
      ],
    );
    detectNavigationCommunities(db);

    const recaller = new Recaller(db, { ...DEFAULT_CONFIG, recallMaxNodes: 2 });
    const recalled = await recaller.recall("常规巡检里 StripeWebhook 怎么配的？");
    expect(recalled.turnMemories[0]!.id).toBe(specific.id);
  });

  it("rejects vector-contradicted literal false positives when embedding is active", async () => {
    const unrelated = addTurn(
      "dsh:old-vpn",
      1,
      "评估节点方案",
      "采用 VPN Gate 公开节点",
      "VPN Gate 节点方案已评估完成。",
      [{ subject: "推荐方案", predicate: "采用", object: "VPN Gate" }],
    );
    saveTurnVector(db, unrelated.id, unrelated.summary, [0, 1]);

    const recaller = new Recaller(db, {
      ...DEFAULT_CONFIG,
      semanticScoreThreshold: 0.7,
    });
    // Query vector is orthogonal (cosine = 0.0) to the stored VPN memory vector
    recaller.setEmbedFn(async () => [1, 0]);

    const recalled = await recaller.recall("好，就照着推荐方案这么改");
    expect(recalled.turnMemories).toEqual([]);
  });

  it("builds a fast topic map and compact chronological Layer-1 navigation index", async () => {
    const first = addTurn(
      "dsh:s1",
      1,
      "设置发布端口",
      "发布端口设为 9090",
      "发布端口已设为 9090。",
      [{ subject: "发布端口", predicate: "设为", object: "9090" }],
    );
    const second = addTurn(
      "dsh:s2",
      2,
      "升级 SQLite WAL",
      "已配置 busy_timeout=5000",
      "SQLite 已配置 busy_timeout=5000。",
      [{ subject: "SQLite", predicate: "配置", object: "busy_timeout=5000" }],
    );
    const topics = listNavigationTopics(db, { limit: 10 });
    expect(topics.map(t => t.term)).toEqual(expect.arrayContaining(["发布端口", "SQLite"]));

    const index = assembleNavigationIndex({
      recalledMemories: [second, first],
      currentSession: "dsh:s1",
      freshTurnCount: 5,
    });
    expect(index.text).toContain("分层导航索引（Layer 1）");
    expect(index.text).toContain("本会话｜turn #1");
    expect(index.text).toContain("session=s2｜turn #2");
    expect(index.text).toContain("gm_read_turn");
    expect(index.text).not.toContain("<episodic_context>");
    expect(index.memoryIds).toEqual([first.id, second.id]);

    // Multi-query recall fuses complementary queries while preserving turnMemories + triples (PR #101)
    const recaller = new Recaller(db, { ...DEFAULT_CONFIG, recallMaxNodes: 4 });
    const multi = await recaller.recallMulti(["发布端口", "SQLite"]);
    expect(multi.turnMemories.map(m => m.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(multi.triples.length).toBeGreaterThanOrEqual(2);
  });
});

describe("DSH layered recallMode, recallScope, and active-pull navigation tools", () => {
  function createMockDshHost() {
    const tools = new Map<string, any>();
    const sections: any[] = [];
    const preStepListeners: Array<(payload: any, next: () => Promise<any>) => Promise<any>> = [];
    const sessionListeners: Array<(session: any, event: any) => void> = [];
    const disposers: Array<() => void | Promise<void>> = [];

    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      llm: { stream: async function* () {} },
      tools: {
        register(def: any) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      systemPrompt: {
        getSectionOrder: () => 42,
        section(def: any) {
          sections.push(def);
          return () => {};
        },
      },
      credentials: { resolve: async () => undefined },
      agents: { list: () => [], get: () => undefined },
      on(event: string, listener: any) {
        if (event === "session/event") sessionListeners.push(listener);
        if (event === "agent/created" || event === "agent/session-start") {
          // exposed via attach helper below
        }
        return () => {};
      },
      effect(register: any) {
        const dispose = register();
        if (typeof dispose === "function") disposers.push(dispose);
        return () => {};
      },
    };

    const agentListeners = new Map<string, Array<(payload: any, next: () => Promise<any>) => Promise<any>>>();
    const attachAgent = (sessionId: string, events: any[], surfaceNodes: number[]) => {
      const agent = {
        id: sessionId,
        session: {
          id: sessionId,
          events,
          snapshotEvents: () => events,
          surface: { nodes: surfaceNodes },
        },
        ctx: {
          on(event: string, listener: any) {
            if (event === "agent/pre-step") preStepListeners.push(listener);
            const list = agentListeners.get(sessionId) ?? [];
            list.push(listener);
            agentListeners.set(sessionId, list);
            return () => {};
          },
        },
      };
      return agent;
    };

    return { ctx, tools, sections, preStepListeners, sessionListeners, disposers, attachAgent };
  }

  it("supports recallMode=index with Layer-1 pointers and Layer-2 gm_read_turn active pull", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gm-dsh-layered-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "memory.db");

    // Seed a completed historical turn directly into the plugin store
    const { openDb } = await import("../src/store/db.ts");
    const seedDb = openDb(dbPath);
    saveMessageOnce(seedDb, "dsh:s-old:1", "dsh:s-old", 1, "user", "部署端口改成多少？");
    saveMessageOnce(seedDb, "dsh:s-old:2", "dsh:s-old", 1, "assistant", "已把部署端口改为 9090 并通过健康检查。");
    const mem = upsertTurnMemory(seedDb, {
      sessionId: "dsh:s-old",
      summary: "部署端口已改为 9090 并通过健康检查。",
      outcome: "completed",
      sources: [
        { messageId: "dsh:s-old:1", turnIndex: 1 },
        { messageId: "dsh:s-old:2", turnIndex: 1 },
      ],
    });
    replaceNavigationTriples(seedDb, mem, [{ subject: "部署端口", predicate: "改为", object: "9090" }]);
    seedDb.close();

    const host = createMockDshHost();
    let createdListener: any;
    const origOn = host.ctx.on.bind(host.ctx);
    host.ctx.on = (event: string, listener: any) => {
      if (event === "agent/created") createdListener = listener;
      return origOn(event, listener);
    };

    applyDsh(host.ctx as any, {
      dbPath,
      extractionEnabled: false,
      contextCompactionEnabled: false,
      recallMode: "index",
    });

    // Auto-registered navigation tools & static positive-CoT systemPrompt section
    expect(host.tools.has("gm_navigate")).toBe(true);
    expect(host.tools.has("gm_read_turn")).toBe(true);
    expect(host.sections).toHaveLength(1);
    expect(host.sections[0].name).toBe("tool:graph-memory-navigation");

    const agent = host.attachAgent("s-new", [], []);
    createdListener({ agent });

    const preStep = host.preStepListeners[0]!;
    const userMsg = { source: { kind: "user" }, content: [{ type: "text", text: "部署端口之前改成了多少？" }] };
    const result = await preStep(
      { agent, messages: [userMsg], step: 1 },
      async () => ({ kind: "enter", messages: [userMsg] }),
    );

    expect(result.messages).toHaveLength(2);
    const injected = result.messages[0].content[0].text;
    expect(injected).toContain("分层导航索引（Layer 1）");
    expect(injected).toContain("session=s-old｜turn #1｜seq 1..2");
    expect(injected).not.toContain("<episodic_context>");

    // Active Layer-2 pull works via DSH native (sessionId, turn) AND legacy memoryId
    const detailByCoords = await host.tools.get("gm_read_turn").execute({ sessionId: "s-old", turn: 1 });
    expect(detailByCoords).toContain("部署端口改成多少？");
    expect(detailByCoords).toContain("已把部署端口改为 9090 并通过健康检查。");

    const detailById = await host.tools.get("gm_read_turn").execute({ memoryId: mem.id });
    expect(detailById).toContain("部署端口改成多少？");

    // Active topic overview works with empty args using DSH native coordinates
    const topicMap = await host.tools.get("gm_navigate").execute({});
    expect(topicMap).toContain("部署端口");
    expect(topicMap).toContain("session=s-old｜turn #1");

    for (const d of host.disposers) await d();
  });

  it("supports recallMode=active-only (zero passive injection) and recallScope=current", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gm-dsh-active-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "memory.db");

    const { openDb } = await import("../src/store/db.ts");
    const seedDb = openDb(dbPath);
    saveMessageOnce(seedDb, "dsh:other:1", "dsh:other", 1, "user", "配置 Nginx 反向代理");
    saveMessageOnce(seedDb, "dsh:other:2", "dsh:other", 1, "assistant", "Nginx 已代理到 8080");
    const otherMem = upsertTurnMemory(seedDb, {
      sessionId: "dsh:other",
      summary: "Nginx 反向代理已指向 8080。",
      outcome: "completed",
      sources: [
        { messageId: "dsh:other:1", turnIndex: 1 },
        { messageId: "dsh:other:2", turnIndex: 1 },
      ],
    });
    replaceNavigationTriples(seedDb, otherMem, [{ subject: "Nginx", predicate: "代理到", object: "8080" }]);
    seedDb.close();

    // 1) active-only: zero passive injection, full active pull via gm_navigate
    const activeHost = createMockDshHost();
    let onCreated1: any;
    activeHost.ctx.on = (event: string, listener: any) => {
      if (event === "agent/created") onCreated1 = listener;
      return () => {};
    };
    applyDsh(activeHost.ctx as any, {
      dbPath,
      extractionEnabled: false,
      contextCompactionEnabled: false,
      recallMode: "active-only",
    });
    const agent1 = activeHost.attachAgent("s-curr", [], []);
    onCreated1({ agent: agent1 });
    const msg = { source: { kind: "user" }, content: [{ type: "text", text: "Nginx 代理到哪个端口？" }] };
    const passiveOut = await activeHost.preStepListeners[0]!(
      { agent: agent1, messages: [msg], step: 1 },
      async () => ({ kind: "enter", messages: [msg] }),
    );
    expect(passiveOut.messages).toHaveLength(1); // Zero passive prompt mutation!

    const pulled = await activeHost.tools.get("gm_navigate").execute({ query: "Nginx" }, { agent: agent1 });
    expect(pulled).toContain("session=other｜turn #1｜seq 1..2");
    expect(pulled).toContain("8080");
    for (const d of activeHost.disposers) await d();

    // 2) recallScope=current: blocks cross-session recall passively and actively
    const scopedHost = createMockDshHost();
    let onCreated2: any;
    scopedHost.ctx.on = (event: string, listener: any) => {
      if (event === "agent/created") onCreated2 = listener;
      return () => {};
    };
    applyDsh(scopedHost.ctx as any, {
      dbPath,
      extractionEnabled: false,
      contextCompactionEnabled: false,
      recallMode: "index",
      recallScope: "current",
    });
    const agent2 = scopedHost.attachAgent("s-curr", [], []);
    onCreated2({ agent: agent2 });
    const scopedOut = await scopedHost.preStepListeners[0]!(
      { agent: agent2, messages: [msg], step: 1 },
      async () => ({ kind: "enter", messages: [msg] }),
    );
    expect(scopedOut.messages).toHaveLength(1); // Cross-session Nginx blocked!
    for (const d of scopedHost.disposers) await d();
  });

  it("falls back directly to DSH native session log by (session, turn) when a turn is unextracted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gm-dsh-native-read-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "memory.db");

    const host = createMockDshHost();
    applyDsh(host.ctx as any, {
      dbPath,
      extractionEnabled: false,
      contextCompactionEnabled: false,
      recallMode: "active-only",
    });
    expect(host.sections[0]?.interpolate).toBe(false);

    const events = [
      { type: "turn/start", seq: 0, data: { turn: 1 } },
      { type: "user/message", seq: 1, surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "第一轮问题：端口设多少？" }] } },
      { type: "assistant/message", seq: 2, surfaceOp: "append", data: { message: { content: [{ type: "text", text: "第一轮回答：设成 9090。" }] } } },
      { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } },
      { type: "turn/start", seq: 4, data: { turn: 2 } },
      { type: "user/message", seq: 5, surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "第二轮问题：顺便查下缓存" }] } },
      { type: "assistant/message", seq: 6, surfaceOp: "append", data: { message: { content: [{ type: "text", text: "第二轮回答：缓存开启。" }] } } },
      { type: "turn/end", seq: 7, data: { turn: 2, reason: { kind: "completed" } } },
    ];
    const agent = host.attachAgent("sess-live", events, [1, 2, 5, 6]);

    // Turn #1 is NOT in SQLite at all, yet gm_read_turn reads exact Turn #1 without bleeding into Turn #2
    const turn1 = await host.tools.get("gm_read_turn").execute({ turn: 1 }, { agent });
    expect(turn1).toContain("Session: sess-live (turn #1, seq 1..2, live DSH log)");
    expect(turn1).toContain("第一轮问题：端口设多少？");
    expect(turn1).toContain("第一轮回答：设成 9090。");
    expect(turn1).not.toContain("第二轮回答");

    for (const d of host.disposers) await d();
  });
});
