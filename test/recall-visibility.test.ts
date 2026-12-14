import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Recaller } from "../src/recaller/recall.ts";
import { filterDshRecallMemories, filterDshRecallNodes } from "../src/format/dsh-recall.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import {
  getNodeSources,
  nodesForTurnMemories,
  replaceNavigationTriples,
  saveMessageOnce,
  saveTurnVector,
  saveVector,
  searchNodes,
  upsertNode,
  upsertTurnMemory,
  type RecallVisibility,
} from "../src/store/store.ts";
import { createTestDb } from "./helpers.ts";

let db: ReturnType<typeof createTestDb>;
let visibility: RecallVisibility;
beforeEach(() => {
  db = createTestDb();
  visibility = { currentSession: "dsh:live", visibleMessageIds: new Set(), hasArchivedHistory: false };
});
afterEach(() => db.close());

const vector = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
function messages(key: string, sessionId: string, visible: boolean) {
  saveMessageOnce(db, `user-${key}`, sessionId, 1, "user", `Q ${key}`);
  saveMessageOnce(db, `assistant-${key}`, sessionId, 1, "assistant", `A ${key}`);
  const sources = [{ messageId: `user-${key}`, turnIndex: 1 }, { messageId: `assistant-${key}`, turnIndex: 1 }];
  if (visible) sources.forEach(source => (visibility.visibleMessageIds as Set<string>).add(source.messageId));
  return sources;
}
function memory(key: string, sessionId: string, cosine: number, visible = false, age = 0) {
  const result = upsertTurnMemory(db, {
    sessionId, summary: `release evidence ${key}`, outcome: "completed", sources: messages(key, sessionId, visible),
  });
  saveTurnVector(db, result.id, result.summary, vector(cosine));
  db.prepare("UPDATE gm_turn_memories SET updated_at=? WHERE id=?").run(Date.now() - age, result.id);
  return result;
}
function node(key: string, sessionId: string, cosine: number, visible = false, withSources = true) {
  const result = upsertNode(db, {
    type: "SKILL", name: key, description: "release port configuration", content: "release port configuration",
  }, sessionId, withSources ? messages(key, sessionId, visible) : []).node;
  saveVector(db, result.id, result.content, vector(cosine));
  return result;
}
function recaller(limit = 2, embed = true) {
  const result = new Recaller(db, { ...DEFAULT_CONFIG, recallMaxNodes: limit, semanticScoreThreshold: 0.8 });
  if (embed) result.setEmbedFn(async () => [1, 0]);
  return result;
}

describe("recall visibility before retrieval limits", () => {
  it("backfills the best cross-session matches while preserving the default ranking and limit", async () => {
    const visible = [memory("live1", "dsh:live", 1, true), memory("live2", "dsh:live", 0.99, true)];
    const historical = [memory("old1", "dsh:old", 0.97), memory("old2", "dsh:old", 0.96)];
    memory("old3", "dsh:old", 0.95);
    const instance = recaller();
    expect((await instance.recall("unmatched-query")).turnMemories.map(m => m.id)).toEqual(visible.map(m => m.id));
    const result = await instance.recall("unmatched-query", { visibility });
    expect(result.turnMemories.map(m => m.id)).toEqual(historical.map(m => m.id));
    expect(filterDshRecallMemories(result.turnMemories, "dsh:live", visibility.visibleMessageIds)).toEqual(result.turnMemories);
  });

  it("keeps same-session evidence if any source is outside the current window", async () => {
    memory("visible", "dsh:live", 1, true);
    const archived = memory("archived", "dsh:live", 0.99, true);
    (visibility.visibleMessageIds as Set<string>).delete(archived.sources[1].messageId);
    const other = memory("other", "dsh:old", 0.98);
    const result = await recaller().recall("unmatched-query", { visibility });
    expect(result.turnMemories.map(m => m.id)).toEqual([archived.id, other.id]);
  });

  it("filters lexical matches before LIMIT when embeddings are unavailable", async () => {
    memory("live1", "dsh:live", 1, true);
    memory("live2", "dsh:live", 0.99, true);
    const old = memory("old1", "dsh:old", 0.97, false, 1000);
    const older = memory("old2", "dsh:old", 0.96, false, 2000);
    const result = await recaller(2, false).recall("release", { visibility });
    expect(result.turnMemories.map(m => m.id)).toEqual([old.id, older.id]);
  });

  it("filters graph candidates before fusion and returns triples for selected memories only", async () => {
    const visible = [memory("live1", "dsh:live", 1, true), memory("live2", "dsh:live", 0.99, true)];
    const old = memory("old", "dsh:old", 0.5);
    for (const item of [...visible, old]) {
      replaceNavigationTriples(db, item, [{ subject: "ReleaseService", predicate: "port", object: "9090" }]);
    }
    const result = await recaller(1, false).recall("ReleaseService", { visibility });
    expect(result.turnMemories.map(m => m.id)).toEqual([old.id]);
    expect(result.triples.length).toBeGreaterThan(0);
    expect(new Set(result.triples.map(t => t.memoryId))).toEqual(new Set([old.id]));
  });

  it("uses visible semantic hits as graph bridges without embedding the query twice", async () => {
    const visible = memory("bridge", "dsh:live", 1, true);
    const old = memory("historical", "dsh:old", 0.5);
    for (const item of [visible, old]) {
      replaceNavigationTriples(db, item, [{ subject: "ReleaseService", predicate: "port", object: "9090" }]);
    }
    let embedCalls = 0;
    const instance = recaller(1);
    instance.setEmbedFn(async () => { embedCalls++; return [1, 0]; });
    const result = await instance.recall("where was the networking endpoint configured?", { visibility });
    expect(result.turnMemories.map(m => m.id)).toEqual([old.id]);
    expect(new Set(result.triples.map(t => t.memoryId))).toEqual(new Set([old.id]));
    expect(embedCalls).toBe(1);
  });

  it.each(["vector", "fts", "like"])("backfills eligible legacy nodes through the %s route", async route => {
    node("visible1", "dsh:live", 1, true);
    node("visible2", "dsh:live", 0.99, true);
    const old = node("historical", "dsh:old", 0.97);
    // Make the filtered nodes rank first in the lexical paths as well.
    db.prepare("UPDATE gm_nodes SET pagerank=100 WHERE source_sessions=?").run(JSON.stringify(["dsh:live"]));
    if (route === "like") db.exec("DROP TABLE gm_nodes_fts");
    const result = await recaller(1, route === "vector").recall(route === "vector" ? "unmatched-query" : "release", { visibility });
    expect(result.nodes.map(n => n.id)).toEqual([old.id]);
    expect(result.turnMemories).toEqual([]);
    expect(filterDshRecallNodes(result.nodes, getNodeSources(db, [old.id]), "dsh:live", visibility.visibleMessageIds, false)).toEqual(result.nodes);
  });

  it("preserves source-free legacy nodes only when their session history is archived", async () => {
    const old = node("source-free", "dsh:live", 1, false, false);
    expect((await recaller(1).recall("unmatched-query", { visibility })).nodes).toEqual([]);
    visibility.hasArchivedHistory = true;
    expect((await recaller(1).recall("unmatched-query", { visibility })).nodes.map(n => n.id)).toEqual([old.id]);
    expect(searchNodes(db, "", 1, false, visibility).map(n => n.id)).toEqual([old.id]);
  });

  it("filters associated nodes before their output limit", () => {
    const capsule = memory("capsule", "dsh:old", 1);
    const alreadyVisible = node("visible-node", "dsh:live", 1, true);
    const historical = node("historical-node", "dsh:old", 0.9);
    // Both nodes share the selected capsule's evidence; the first node also
    // has visible evidence, so make all its references visible to exclude it.
    for (const source of capsule.sources) {
      db.prepare("INSERT INTO gm_node_sources (node_id, session_id, message_id, turn_index) VALUES (?,?,?,?)")
        .run(alreadyVisible.id, "dsh:live", source.messageId, 1);
      (visibility.visibleMessageIds as Set<string>).add(source.messageId);
    }
    db.prepare("INSERT INTO gm_node_sources (node_id, session_id, message_id, turn_index) VALUES (?,?,?,?)")
      .run(historical.id, "dsh:old", capsule.sources[0].messageId, 1);
    db.prepare("UPDATE gm_nodes SET updated_at=updated_at+1000 WHERE id=?").run(alreadyVisible.id);
    expect(nodesForTurnMemories(db, [capsule.id], 1, visibility).map(n => n.id)).toEqual([historical.id]);
  });
});
