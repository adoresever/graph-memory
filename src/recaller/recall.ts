/**
 * graph-memory — 跨对话召回
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 *
 * Query recall is deliberately relevance-first: vector ranking is preserved,
 * with FTS5 as an exact-term/failure fallback. Graph centrality is useful for
 * offline graph inspection, but must not displace the memories most similar
 * to the current user question.
 */

import { type DatabaseSyncInstance } from "../store/sqlite.ts";
import { createHash } from "crypto";
import type { GmConfig, RecallResult, GmNode, GmTurnMemory } from "../types.ts";
import type { EmbedFn } from "../engine/embed.ts";
import {
  searchNodes, vectorSearchWithScore,
  graphWalk,
  saveVector, getVectorHash,
  searchTurnMemories, turnMemoryVectorSearchWithScore,
  nodesForTurnMemories, saveTurnVector, getTurnVectorHash,
  getNavigationTriplesForMemories,
  findNavigationSeedTermIds, navigationCandidateTermIds,
  rankTurnMemoryIdsByNavigation, getTurnMemoriesByIds,
  getNavigationTermDocFreq, getTurnMemoryVectorScores,
  hasTurnMemories,
  type RecallVisibility,
} from "../store/store.ts";
import { personalizedNavigationPageRank } from "../graph/pagerank.ts";

export class Recaller {
  private embed: EmbedFn | null = null;
  private embeddingFingerprint = "";

  constructor(private db: DatabaseSyncInstance, private cfg: GmConfig) {}

  setEmbedFn(fn: EmbedFn, fingerprint = ""): void {
    this.embed = fn;
    this.embeddingFingerprint = fingerprint;
  }

  async recall(
    query: string,
    options: { visibility?: RecallVisibility; allowReverseMatch?: boolean } = {},
  ): Promise<RecallResult> {
    const limit = this.cfg.recallMaxNodes;
    const { visibility, allowReverseMatch = false } = options;
    let queryVector: number[] | undefined;
    if (this.embed) {
      try {
        queryVector = await this.embed(query, "query");
      } catch {
        // The lexical path remains available when the embedding provider is
        // temporarily unavailable.
      }
    }

    const directMemories = this.recallTurnMemories(query, limit, queryVector, visibility);
    const seedIds = findNavigationSeedTermIds(
      this.db,
      query,
      visibility
        ? () => this.recallTurnMemories(query, limit, queryVector).map(memory => memory.id)
        : directMemories.map(memory => memory.id),
      { allowReverseMatch },
    );
    let graphMemories: GmTurnMemory[] = [];
    let navigationScores = new Map<string, number>();
    if (seedIds.length) {
      const termDocFreq = getNavigationTermDocFreq(this.db);
      const seedWeights = new Map<string, number>();
      for (const seedId of seedIds) {
        const df = termDocFreq.get(seedId) ?? 1;
        // IDF hub dampening (ported from ChaTV): high-degree terms appearing
        // across many turns are dampened so specific entities lead PPR.
        seedWeights.set(seedId, df > 6 ? 1 / Math.log2(df) : 1);
      }
      const candidateTermIds = navigationCandidateTermIds(this.db, seedIds);
      const rawScores = personalizedNavigationPageRank(
        this.db,
        seedIds,
        candidateTermIds,
        this.cfg,
        seedWeights,
      ).scores;
      for (const [termId, score] of rawScores) {
        if (score <= 0) continue;
        const df = termDocFreq.get(termId) ?? 1;
        const dampened = df > 8 ? score / (1 + (df - 8) * 0.5) : score;
        navigationScores.set(termId, dampened);
      }
      graphMemories = getTurnMemoriesByIds(
        this.db,
        rankTurnMemoryIdsByNavigation(this.db, navigationScores),
        visibility,
      );
      // When an embedding provider is active and direct semantic search found
      // no matching turn, guard against an unrelated literal-seed false
      // positive whose stored vector strongly contradicts the query.
      if (queryVector && !directMemories.length && graphMemories.length) {
        const threshold = this.cfg.semanticScoreThreshold ?? 0.7;
        const contradictionFloor = Math.min(0.3, threshold * 0.5);
        const vecScores = getTurnMemoryVectorScores(
          this.db,
          queryVector,
          graphMemories.map(memory => memory.id),
        );
        graphMemories = graphMemories.filter(memory => {
          const score = vecScores.get(memory.id);
          return score === undefined || score >= contradictionFloor;
        });
      }
    }
    const turnMemories = this.mergeTurnMemoryRanks(directMemories, graphMemories, limit);
    if (turnMemories.length) {
      const memoryIds = turnMemories.map(memory => memory.id);
      const nodes = nodesForTurnMemories(
        this.db,
        memoryIds,
        limit,
        visibility,
      );
      const { edges } = graphWalk(this.db, nodes.map(node => node.id), 0);
      return {
        nodes,
        edges,
        turnMemories,
        triples: getNavigationTriplesForMemories(this.db, memoryIds, navigationScores),
      };
    }

    // Databases created before the turn-memory migration remain searchable.
    // The same confidence rule applies; a legacy node match cannot bypass it.
    return this.recallPrecise(query, limit, queryVector, hasTurnMemories(this.db), visibility);
  }

  /**
   * Run multiple bounded recall queries and fuse results with deduplication
   * while preserving the full layered `RecallResult` (`turnMemories`,
   * `triples`, `nodes`, `edges`). Addresses the core multi-query need from
   * PR #101 without noisy bigram skill-catalog expansion.
   */
  async recallMulti(
    queries: readonly string[],
    options: { visibility?: RecallVisibility; allowReverseMatch?: boolean; maxQueries?: number } = {},
  ): Promise<RecallResult> {
    const maxQueries = Math.max(1, Math.min(8, options.maxQueries ?? 4));
    const uniqueQueries = Array.from(new Set(
      queries.map(q => q.trim()).filter(Boolean),
    )).slice(0, maxQueries);
    if (!uniqueQueries.length) return { nodes: [], edges: [], turnMemories: [], triples: [] };
    if (uniqueQueries.length === 1) return this.recall(uniqueQueries[0]!, options);

    const results = await Promise.all(uniqueQueries.map(q => this.recall(q, options)));
    return Recaller.mergeMany(results, this.cfg.recallMaxNodes);
  }

  static mergeMany(results: readonly RecallResult[], limit: number): RecallResult {
    const turnScores = new Map<string, { memory: GmTurnMemory; score: number }>();
    const nodeMap = new Map<string, GmNode>();
    const edgeMap = new Map<string, RecallResult["edges"][number]>();
    const tripleMap = new Map<string, RecallResult["triples"][number]>();

    for (const res of results) {
      res.turnMemories.forEach((memory, index) => {
        const entry = turnScores.get(memory.id);
        const add = 1 / (60 + index + 1);
        if (entry) entry.score += add;
        else turnScores.set(memory.id, { memory, score: add });
      });
      for (const triple of res.triples) {
        if (!tripleMap.has(triple.id)) tripleMap.set(triple.id, triple);
      }
      for (const node of res.nodes) {
        if (!nodeMap.has(node.id) && nodeMap.size < limit) nodeMap.set(node.id, node);
      }
      for (const edge of res.edges) {
        if (!edgeMap.has(edge.id)) edgeMap.set(edge.id, edge);
      }
    }

    const turnMemories = Array.from(turnScores.values())
      .sort((a, b) =>
        b.score - a.score
        || b.memory.updatedAt - a.memory.updatedAt
        || a.memory.id.localeCompare(b.memory.id)
      )
      .slice(0, limit)
      .map(entry => entry.memory);
    const keptMemoryIds = new Set(turnMemories.map(m => m.id));
    const triples = Array.from(tripleMap.values()).filter(t => keptMemoryIds.has(t.memoryId));
    const nodes = Array.from(nodeMap.values());
    const keptNodeIds = new Set(nodes.map(n => n.id));
    const edges = Array.from(edgeMap.values()).filter(e => keptNodeIds.has(e.fromId) && keptNodeIds.has(e.toId));
    return { nodes, edges, turnMemories, triples };
  }

  /**
   * Fuse independent summary and graph ranks without mixing incomparable
   * cosine and PageRank score scales. A memory supported by both routes rises;
   * exact summary matches keep tie priority over graph-only expansion.
   */
  private mergeTurnMemoryRanks(
    direct: GmTurnMemory[],
    graph: GmTurnMemory[],
    limit: number,
  ): GmTurnMemory[] {
    const candidates = new Map<string, {
      memory: GmTurnMemory;
      score: number;
      directRank: number;
    }>();
    direct.forEach((memory, index) => {
      candidates.set(memory.id, {
        memory,
        score: 1 / (index + 1),
        directRank: index,
      });
    });
    graph.forEach((memory, index) => {
      const existing = candidates.get(memory.id);
      if (existing) {
        existing.score += 1 / (index + 1);
      } else {
        candidates.set(memory.id, {
          memory,
          score: 1 / (index + 1),
          directRank: Number.POSITIVE_INFINITY,
        });
      }
    });
    return Array.from(candidates.values())
      .sort((left, right) =>
        right.score - left.score
        || left.directRank - right.directRank
        || right.memory.updatedAt - left.memory.updatedAt
        || left.memory.id.localeCompare(right.memory.id)
      )
      .slice(0, limit)
      .map(candidate => candidate.memory);
  }

  private recallTurnMemories(
    query: string,
    limit: number,
    queryVector?: number[],
    visibility?: RecallVisibility,
  ): GmTurnMemory[] {
    const lexical = searchTurnMemories(this.db, query, limit, visibility);
    const threshold = this.cfg.semanticScoreThreshold;
    const semantic = queryVector && threshold !== undefined
      ? turnMemoryVectorSearchWithScore(this.db, queryVector, limit, threshold, visibility)
      : [];
    const selected: GmTurnMemory[] = [];
    const seen = new Set<string>();
    const append = (memory: GmTurnMemory) => {
      if (selected.length >= limit || seen.has(memory.id)) return;
      seen.add(memory.id);
      selected.push(memory);
    };
    for (const { memory } of semantic) append(memory);
    for (const memory of lexical) append(memory);
    return selected;
  }

  /**
   * Preserve semantic rank. FTS5 contributes exact terms and is the complete
   * fallback when the embedding provider is absent or temporarily fails.
   */
  private async recallPrecise(
    query: string,
    limit: number,
    queryVector?: number[],
    legacyOnly = false,
    visibility?: RecallVisibility,
  ): Promise<RecallResult> {
    const lexical = searchNodes(this.db, query, limit, legacyOnly, visibility);
    const threshold = this.cfg.semanticScoreThreshold;
    const semantic = queryVector && threshold !== undefined
      ? vectorSearchWithScore(
          this.db,
          queryVector,
          limit,
          threshold,
          legacyOnly,
          visibility,
        )
      : [];
    const selected: GmNode[] = [];
    const selectedIds = new Set<string>();
    const append = (node: GmNode) => {
      if (selected.length >= limit || selectedIds.has(node.id)) return;
      selected.push(node);
      selectedIds.add(node.id);
    };
    for (const { node } of semantic) append(node);
    for (const node of lexical) append(node);
    if (!selected.length) return { nodes: [], edges: [], turnMemories: [], triples: [] };

    // Depth zero asks the store only for edges whose two endpoints are direct
    // query matches. No unrelated graph hub is allowed to enter the prompt.
    const { edges } = graphWalk(this.db, selected.map(node => node.id), 0);
    return { nodes: selected, edges, turnMemories: [], triples: [] };
  }

  /** 异步同步 embedding，不阻塞主流程 */
  async syncEmbed(node: GmNode): Promise<void> {
    if (!this.embed) return;
    const temporal = Object.keys(node.temporal).length ? `\n时间语义: ${JSON.stringify(node.temporal)}` : "";
    const text = `${node.name}: ${node.description}\n${node.content}${temporal}`;
    const hashInput = this.embeddingFingerprint ? `${this.embeddingFingerprint}\0${text}` : text;
    const hash = createHash("md5").update(hashInput).digest("hex");
    if (getVectorHash(this.db, node.id) === hash) return;
    try {
      const vec = await this.embed(text, "db");
      if (vec.length) saveVector(this.db, node.id, hashInput, vec);
    } catch { /* 不影响主流程 */ }
  }

  /** Keep the compact episodic layer independently searchable. */
  async syncTurnMemoryEmbed(memory: GmTurnMemory): Promise<void> {
    if (!this.embed) return;
    const text = `${memory.outcome}: ${memory.summary}`;
    const hashInput = this.embeddingFingerprint ? `${this.embeddingFingerprint}\0${text}` : text;
    const hash = createHash("md5").update(hashInput).digest("hex");
    if (getTurnVectorHash(this.db, memory.id) === hash) return;
    try {
      const vec = await this.embed(text, "db");
      if (vec.length) saveTurnVector(this.db, memory.id, hashInput, vec);
    } catch { /* 不影响主流程 */ }
  }
}
