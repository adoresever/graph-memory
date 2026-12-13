import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
const remoteInitializers = [];
/** DSH Typert service exposing only bounded, read-only graph operations. */
export class GraphMemoryProRemoteService extends TypertRemoteService {
    #api;
    constructor(ctx, api) {
        super(ctx, "graphMemoryPro");
        this.#api = api;
        for (const initialize of remoteInitializers)
            initialize.call(this);
    }
    /** Return one validated, bounded legacy concept graph projection. */
    snapshot(request) {
        return this.#api.getSnapshot(request);
    }
    /** Return bounded content for one selected opaque legacy node id. */
    detail(id) {
        return this.#api.getNodeDetail(id);
    }
    /** Return one validated, bounded SPO navigation graph projection (Issue #121). */
    navigationSnapshot(request) {
        return this.#api.getNavigationSnapshot(request);
    }
    /** Return bounded turn summaries and source provenance for one navigation term. */
    navigationDetail(id) {
        return this.#api.getNavigationTermDetail(id);
    }
}
function markRemote(method) {
    Remote(method)(GraphMemoryProRemoteService.prototype[method], {
        name: method,
        private: false,
        static: false,
        addInitializer(initializer) {
            remoteInitializers.push(initializer);
        },
    });
}
markRemote("snapshot");
markRemote("detail");
markRemote("navigationSnapshot");
markRemote("navigationDetail");
