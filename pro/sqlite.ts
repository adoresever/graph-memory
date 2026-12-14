import type { DatabaseSyncInstance } from "../src/store/sqlite.ts";
import { openDb } from "../src/store/db.ts";
import {
  allActiveNodes,
  allEdges,
  findById,
  getStats,
  getTurnMemorySourceMessages,
  searchNodes,
} from "../src/store/store.ts";
import type { GmEdge, GmNode, NodeType, TurnOutcome } from "../src/types.ts";
import type {
  GraphMemoryProHostApi,
  GraphNodeDetail,
  GraphNodeId,
  GraphSnapshot,
  GraphSnapshotEdge,
  GraphSnapshotNode,
  GraphSnapshotRequest,
  NavigationSnapshot,
  NavigationSnapshotEdge,
  NavigationSnapshotNode,
  NavigationSnapshotRequest,
  NavigationTermDetail,
  NavigationTermId,
  NavigationTripleId,
} from "./types.ts";

export const DEFAULT_SNAPSHOT_NODE_LIMIT = 200;
export const MAX_SNAPSHOT_NODE_LIMIT = 1_000;
export const DEFAULT_SNAPSHOT_EDGE_LIMIT = 2_000;
export const MAX_SNAPSHOT_EDGE_LIMIT = 10_000;
export const DEFAULT_OVERVIEW_TEXT_LIMIT = 1_000;
export const DEFAULT_DETAIL_CONTENT_LIMIT = 20_000;
export const MAX_TEXT_LIMIT = 100_000;

export interface SqliteGraphSnapshotStoreOptions {
  dbPath: string;
  defaultNodeLimit?: number;
  maxNodeLimit?: number;
  maxEdgeLimit?: number;
  overviewTextLimit?: number;
  detailContentLimit?: number;
}

function integerWithin(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, received ${value}`);
  }
  return value;
}

function bounded(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function snapshotNode(node: GmNode, textLimit: number): GraphSnapshotNode {
  return {
    id: node.id as GraphNodeId,
    type: node.type,
    name: node.name,
    description: bounded(node.description, textLimit).text,
    status: node.status,
    validatedCount: node.validatedCount,
    sourceSessionCount: node.sourceSessions.length,
    communityId: node.communityId,
    pagerank: node.pagerank,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

function snapshotEdge(edge: GmEdge, textLimit: number): GraphSnapshotEdge {
  return {
    id: edge.id as GraphSnapshotEdge["id"],
    fromId: edge.fromId as GraphNodeId,
    toId: edge.toId as GraphNodeId,
    type: edge.type,
    instruction: bounded(edge.instruction, textLimit).text,
    ...(edge.condition ? { condition: bounded(edge.condition, textLimit).text } : {}),
    createdAt: edge.createdAt,
  };
}

/** SQLite-backed implementation shared with the Community memory engine. */
export class SqliteGraphSnapshotStore implements GraphMemoryProHostApi {
  readonly #db: DatabaseSyncInstance;
  readonly #defaultNodeLimit: number;
  readonly #maxNodeLimit: number;
  readonly #maxEdgeLimit: number;
  readonly #overviewTextLimit: number;
  readonly #detailContentLimit: number;
  #closed = false;

  constructor(options: SqliteGraphSnapshotStoreOptions) {
    this.#maxNodeLimit = integerWithin(
      "maxNodeLimit",
      options.maxNodeLimit ?? MAX_SNAPSHOT_NODE_LIMIT,
      1,
      MAX_SNAPSHOT_NODE_LIMIT,
    );
    this.#defaultNodeLimit = integerWithin(
      "defaultNodeLimit",
      options.defaultNodeLimit ?? Math.min(DEFAULT_SNAPSHOT_NODE_LIMIT, this.#maxNodeLimit),
      1,
      this.#maxNodeLimit,
    );
    this.#maxEdgeLimit = integerWithin(
      "maxEdgeLimit",
      options.maxEdgeLimit ?? DEFAULT_SNAPSHOT_EDGE_LIMIT,
      1,
      MAX_SNAPSHOT_EDGE_LIMIT,
    );
    this.#overviewTextLimit = integerWithin(
      "overviewTextLimit",
      options.overviewTextLimit ?? DEFAULT_OVERVIEW_TEXT_LIMIT,
      1,
      MAX_TEXT_LIMIT,
    );
    this.#detailContentLimit = integerWithin(
      "detailContentLimit",
      options.detailContentLimit ?? DEFAULT_DETAIL_CONTENT_LIMIT,
      1,
      MAX_TEXT_LIMIT,
    );
    this.#db = openDb(options.dbPath);
  }

  getSnapshot(request: GraphSnapshotRequest = {}): GraphSnapshot {
    this.#assertOpen();
    const maxNodes = integerWithin(
      "maxNodes",
      request.maxNodes ?? this.#defaultNodeLimit,
      1,
      this.#maxNodeLimit,
    );
    const allowedTypes = this.#nodeTypes(request.nodeTypes);
    const query = request.query?.trim() ?? "";
    const candidates = query
      ? searchNodes(this.#db, query, this.#maxNodeLimit + 1)
      : allActiveNodes(this.#db)
        .sort((left, right) => right.pagerank - left.pagerank || right.updatedAt - left.updatedAt);
    const filtered = candidates.filter((node) => !allowedTypes || allowedTypes.has(node.type));
    const selected = filtered.slice(0, maxNodes);
    const nodeIds = new Set(selected.map((node) => node.id));
    const matchingEdges = allEdges(this.#db).filter(
      (edge) => nodeIds.has(edge.fromId) && nodeIds.has(edge.toId),
    );
    const stats = getStats(this.#db);

    return {
      generatedAt: Date.now(),
      nodes: selected.map((node) => snapshotNode(node, this.#overviewTextLimit)),
      edges: matchingEdges.slice(0, this.#maxEdgeLimit)
        .map((edge) => snapshotEdge(edge, this.#overviewTextLimit)),
      totals: { nodes: stats.totalNodes, edges: stats.totalEdges },
      truncated: {
        nodes: filtered.length > selected.length,
        edges: matchingEdges.length > this.#maxEdgeLimit,
      },
    };
  }

  getNodeDetail(id: GraphNodeId): GraphNodeDetail | null {
    this.#assertOpen();
    const node = findById(this.#db, String(id));
    if (!node || node.status !== "active") return null;
    const content = bounded(node.content, this.#detailContentLimit);
    return {
      ...snapshotNode(node, this.#overviewTextLimit),
      content: content.text,
      contentTruncated: content.truncated,
    };
  }

  /**
   * Bounded projection of the live SPO navigation layer (`gm_navigation_terms`
   * and `gm_navigation_triples`). Keeps raw session IDs and source dialogue out
   * of overview snapshots; full provenance loads only on explicit term detail.
   */
  getNavigationSnapshot(request: NavigationSnapshotRequest = {}): NavigationSnapshot {
    this.#assertOpen();
    const maxNodes = integerWithin(
      "maxNodes",
      request.maxNodes ?? this.#defaultNodeLimit,
      1,
      this.#maxNodeLimit,
    );
    const maxEdges = integerWithin(
      "maxEdges",
      request.maxEdges ?? this.#maxEdgeLimit,
      1,
      this.#maxEdgeLimit,
    );
    const query = request.query?.trim().toLocaleLowerCase() ?? "";

    const rawTerms = (this.#db.prepare(`
      SELECT t.id, t.normalized, t.display_text, t.community_id, t.created_at, t.updated_at,
             COUNT(DISTINCT tr.memory_id) AS memory_count,
             COUNT(tr.id) AS triple_count,
             COUNT(DISTINCT tr.session_id) AS session_count
      FROM gm_navigation_terms t
      LEFT JOIN gm_navigation_triples tr ON tr.subject_id=t.id OR tr.object_id=t.id
      GROUP BY t.id
      ORDER BY memory_count DESC, triple_count DESC, t.updated_at DESC, t.id
    `).all() as Array<{
      id: string;
      normalized: string;
      display_text: string;
      community_id: string | null;
      created_at: number;
      updated_at: number;
      memory_count: number;
      triple_count: number;
      session_count: number;
    }>);

    let matchedTerms = rawTerms;
    if (query) {
      const directIds = new Set(
        rawTerms
          .filter(term => term.normalized.includes(query) || query.includes(term.normalized))
          .map(term => term.id),
      );
      if (directIds.size) {
        // Include 1-hop SPO neighbors so a topic query yields a connected subgraph.
        const neighborRows = this.#db.prepare(
          "SELECT subject_id, object_id FROM gm_navigation_triples",
        ).all() as Array<{ subject_id: string; object_id: string }>;
        const expanded = new Set(directIds);
        for (const row of neighborRows) {
          if (directIds.has(row.subject_id)) expanded.add(row.object_id);
          if (directIds.has(row.object_id)) expanded.add(row.subject_id);
        }
        matchedTerms = rawTerms
          .filter(term => expanded.has(term.id))
          .sort((a, b) =>
            Number(directIds.has(b.id)) - Number(directIds.has(a.id))
            || b.memory_count - a.memory_count
            || b.updated_at - a.updated_at
            || a.id.localeCompare(b.id)
          );
      } else {
        matchedTerms = [];
      }
    }

    const selected = matchedTerms.slice(0, maxNodes);
    const selectedIds = new Set(selected.map(term => term.id));
    const matchingEdges = (this.#db.prepare(`
      SELECT id, memory_id, subject_id, predicate, object_id, created_at
      FROM gm_navigation_triples
      ORDER BY created_at DESC, id
    `).all() as Array<{
      id: string;
      memory_id: string;
      subject_id: string;
      predicate: string;
      object_id: string;
      created_at: number;
    }>).filter(edge => selectedIds.has(edge.subject_id) && selectedIds.has(edge.object_id));

    const stats = getStats(this.#db);
    const nodes: NavigationSnapshotNode[] = selected.map(term => ({
      id: term.id as NavigationTermId,
      displayText: bounded(String(term.display_text), this.#overviewTextLimit).text,
      communityId: term.community_id ? String(term.community_id) : null,
      memoryCount: Number(term.memory_count),
      tripleCount: Number(term.triple_count),
      sessionCount: Number(term.session_count),
      createdAt: Number(term.created_at),
      updatedAt: Number(term.updated_at),
    }));
    const edges: NavigationSnapshotEdge[] = matchingEdges.slice(0, maxEdges).map(edge => ({
      id: edge.id as NavigationTripleId,
      fromId: edge.subject_id as NavigationTermId,
      toId: edge.object_id as NavigationTermId,
      predicate: bounded(String(edge.predicate), this.#overviewTextLimit).text,
      memoryId: String(edge.memory_id),
      createdAt: Number(edge.created_at),
    }));

    return {
      generatedAt: Date.now(),
      nodes,
      edges,
      totals: {
        terms: stats.navigationTerms,
        triples: stats.navigationTriples,
        turnMemories: stats.turnMemories,
      },
      truncated: {
        nodes: matchedTerms.length > selected.length,
        edges: matchingEdges.length > maxEdges,
      },
    };
  }

  getNavigationTermDetail(id: NavigationTermId): NavigationTermDetail | null {
    this.#assertOpen();
    const termId = String(id);
    const row = this.#db.prepare(`
      SELECT t.id, t.display_text, t.community_id, t.created_at, t.updated_at,
             COUNT(DISTINCT tr.memory_id) AS memory_count,
             COUNT(tr.id) AS triple_count,
             COUNT(DISTINCT tr.session_id) AS session_count
      FROM gm_navigation_terms t
      LEFT JOIN gm_navigation_triples tr ON tr.subject_id=t.id OR tr.object_id=t.id
      WHERE t.id=?
      GROUP BY t.id
    `).get(termId) as any;
    if (!row) return null;

    const tripleRows = this.#db.prepare(`
      SELECT tr.id, tr.memory_id, tr.subject_id, tr.predicate, tr.object_id, tr.created_at,
             s.display_text AS subject_text, o.display_text AS object_text
      FROM gm_navigation_triples tr
      JOIN gm_navigation_terms s ON s.id=tr.subject_id
      JOIN gm_navigation_terms o ON o.id=tr.object_id
      WHERE tr.subject_id=? OR tr.object_id=?
      ORDER BY tr.created_at DESC, tr.id
      LIMIT 50
    `).all(termId, termId) as any[];

    const memoryIds = Array.from(new Set(tripleRows.map(tr => String(tr.memory_id)))).slice(0, 20);
    const memStmt = this.#db.prepare("SELECT id, summary, outcome, created_at FROM gm_turn_memories WHERE id=?");
    const memories: NavigationTermDetail["memories"] = [];
    for (const memoryId of memoryIds) {
      const mem = memStmt.get(memoryId) as any;
      if (!mem) continue;
      const summaryBounded = bounded(String(mem.summary), this.#detailContentLimit);
      const sources = getTurnMemorySourceMessages(this.#db, memoryId).map(src => {
        const textBounded = bounded(src.text, this.#detailContentLimit);
        return {
          turnIndex: src.turnIndex,
          role: src.role,
          text: textBounded.text,
          textTruncated: textBounded.truncated,
        };
      });
      memories.push({
        memoryId: String(mem.id),
        outcome: mem.outcome as TurnOutcome,
        summary: summaryBounded.text,
        summaryTruncated: summaryBounded.truncated,
        createdAt: Number(mem.created_at),
        sources,
      });
    }

    return {
      id: String(row.id) as NavigationTermId,
      displayText: bounded(String(row.display_text), this.#overviewTextLimit).text,
      communityId: row.community_id ? String(row.community_id) : null,
      memoryCount: Number(row.memory_count),
      tripleCount: Number(row.triple_count),
      sessionCount: Number(row.session_count),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      triples: tripleRows.map(tr => {
        const outgoing = String(tr.subject_id) === termId;
        return {
          id: String(tr.id) as NavigationTripleId,
          direction: outgoing ? "outgoing" : "incoming",
          predicate: bounded(String(tr.predicate), this.#overviewTextLimit).text,
          peerId: String(outgoing ? tr.object_id : tr.subject_id) as NavigationTermId,
          peerText: bounded(String(outgoing ? tr.object_text : tr.subject_text), this.#overviewTextLimit).text,
          memoryId: String(tr.memory_id),
          createdAt: Number(tr.created_at),
        };
      }),
      memories,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #nodeTypes(types: NodeType[] | undefined): Set<NodeType> | undefined {
    if (!types?.length) return undefined;
    const allowed = new Set<NodeType>();
    for (const type of types) {
      if (type !== "TASK" && type !== "SKILL" && type !== "EVENT") {
        throw new TypeError(`nodeTypes contains unsupported value ${JSON.stringify(type)}`);
      }
      allowed.add(type);
    }
    return allowed;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Graph Memory Pro snapshot store is closed");
  }
}
