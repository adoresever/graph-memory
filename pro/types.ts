import type { EdgeType, NodeStatus, NodeType, TurnOutcome } from "../src/types.ts";

/** Opaque graph node identifier accepted by the Pro Host API. */
export type GraphNodeId = string & { readonly __graphNodeId: unique symbol };

/** Opaque graph edge identifier emitted by the Pro Host API. */
export type GraphEdgeId = string & { readonly __graphEdgeId: unique symbol };

/** Opaque navigation term identifier accepted by the Pro Host API. */
export type NavigationTermId = string & { readonly __navigationTermId: unique symbol };

/** Opaque navigation triple identifier emitted by the Pro Host API. */
export type NavigationTripleId = string & { readonly __navigationTripleId: unique symbol };

/** Filters and result limits for a browser-safe graph projection. */
export interface GraphSnapshotRequest {
  query?: string;
  nodeTypes?: NodeType[];
  maxNodes?: number;
}

/** Node fields safe to render in a graph overview. */
export interface GraphSnapshotNode {
  id: GraphNodeId;
  type: NodeType;
  name: string;
  description: string;
  status: NodeStatus;
  validatedCount: number;
  sourceSessionCount: number;
  communityId: string | null;
  pagerank: number;
  createdAt: number;
  updatedAt: number;
}

/** Edge fields safe to render in a graph overview. */
export interface GraphSnapshotEdge {
  id: GraphEdgeId;
  fromId: GraphNodeId;
  toId: GraphNodeId;
  type: EdgeType;
  instruction: string;
  condition?: string;
  createdAt: number;
}

/** Bounded graph data transferred from the DSH Host to a trusted Client plugin. */
export interface GraphSnapshot {
  generatedAt: number;
  nodes: GraphSnapshotNode[];
  edges: GraphSnapshotEdge[];
  totals: {
    nodes: number;
    edges: number;
  };
  truncated: {
    nodes: boolean;
    edges: boolean;
  };
}

/** Full content fetched only after the user selects a known node identifier. */
export interface GraphNodeDetail extends GraphSnapshotNode {
  content: string;
  contentTruncated: boolean;
}

/** Filters and limits for the live SPO navigation-graph projection (Issue #121). */
export interface NavigationSnapshotRequest {
  query?: string;
  maxNodes?: number;
  maxEdges?: number;
}

/** Browser-safe overview node derived from `gm_navigation_terms`. */
export interface NavigationSnapshotNode {
  id: NavigationTermId;
  displayText: string;
  communityId: string | null;
  memoryCount: number;
  tripleCount: number;
  sessionCount: number;
  createdAt: number;
  updatedAt: number;
}

/** Browser-safe overview edge derived from `gm_navigation_triples` (natural-language predicate). */
export interface NavigationSnapshotEdge {
  id: NavigationTripleId;
  fromId: NavigationTermId;
  toId: NavigationTermId;
  predicate: string;
  memoryId: string;
  createdAt: number;
}

/** Bounded SPO navigation graph projection (no raw session IDs or full message bodies). */
export interface NavigationSnapshot {
  generatedAt: number;
  nodes: NavigationSnapshotNode[];
  edges: NavigationSnapshotEdge[];
  totals: {
    terms: number;
    triples: number;
    turnMemories: number;
  };
  truncated: {
    nodes: boolean;
    edges: boolean;
  };
}

/** Bounded turn summary & source Q/A provenance fetched only when selecting one term. */
export interface NavigationTermDetail extends NavigationSnapshotNode {
  triples: Array<{
    id: NavigationTripleId;
    direction: "outgoing" | "incoming";
    predicate: string;
    peerId: NavigationTermId;
    peerText: string;
    memoryId: string;
    createdAt: number;
  }>;
  memories: Array<{
    memoryId: string;
    outcome: TurnOutcome;
    summary: string;
    summaryTruncated: boolean;
    createdAt: number;
    sources: Array<{
      turnIndex: number;
      role: string;
      text: string;
      textTruncated: boolean;
    }>;
  }>;
}

/** Host-owned read API; no database handle, query language, or credential crosses it. */
export interface GraphMemoryProHostApi {
  getSnapshot(request?: GraphSnapshotRequest): GraphSnapshot;
  getNodeDetail(id: GraphNodeId): GraphNodeDetail | null;
  getNavigationSnapshot(request?: NavigationSnapshotRequest): NavigationSnapshot;
  getNavigationTermDetail(id: NavigationTermId): NavigationTermDetail | null;
}
