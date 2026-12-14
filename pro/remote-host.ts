import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import type {
  GraphMemoryProHostApi,
  GraphNodeDetail,
  GraphNodeId,
  GraphSnapshot,
  GraphSnapshotRequest,
  NavigationSnapshot,
  NavigationSnapshotRequest,
  NavigationTermDetail,
  NavigationTermId,
} from "./types.ts";

type RemoteInitializer = (this: GraphMemoryProRemoteService) => void;
const remoteInitializers: RemoteInitializer[] = [];

/** DSH Typert service exposing only bounded, read-only graph operations. */
export class GraphMemoryProRemoteService extends TypertRemoteService {
  readonly #api: GraphMemoryProHostApi;

  constructor(ctx: unknown, api: GraphMemoryProHostApi) {
    super(ctx, "graphMemoryPro");
    this.#api = api;
    for (const initialize of remoteInitializers) initialize.call(this);
  }

  /** Return one validated, bounded legacy concept graph projection. */
  snapshot(request: GraphSnapshotRequest): GraphSnapshot {
    return this.#api.getSnapshot(request);
  }

  /** Return bounded content for one selected opaque legacy node id. */
  detail(id: GraphNodeId): GraphNodeDetail | null {
    return this.#api.getNodeDetail(id);
  }

  /** Return one validated, bounded SPO navigation graph projection (Issue #121). */
  navigationSnapshot(request: NavigationSnapshotRequest): NavigationSnapshot {
    return this.#api.getNavigationSnapshot(request);
  }

  /** Return bounded turn summaries and source provenance for one navigation term. */
  navigationDetail(id: NavigationTermId): NavigationTermDetail | null {
    return this.#api.getNavigationTermDetail(id);
  }
}

function markRemote(method: "snapshot" | "detail" | "navigationSnapshot" | "navigationDetail"): void {
  Remote(method)(GraphMemoryProRemoteService.prototype[method] as (...args: any[]) => any, {
    name: method,
    private: false,
    static: false,
    addInitializer(initializer: RemoteInitializer) {
      remoteInitializers.push(initializer);
    },
  } as unknown as ClassMethodDecoratorContext);
}

markRemote("snapshot");
markRemote("detail");
markRemote("navigationSnapshot");
markRemote("navigationDetail");
