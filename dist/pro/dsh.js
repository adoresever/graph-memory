import { SqliteGraphSnapshotStore } from "./sqlite.js";
import { GraphMemoryProRemoteService } from "./remote-host.js";
export const name = "graph-memory-pro-dsh";
export const inject = ["tools"];
export const GRAPH_MEMORY_PRO_SERVICE = "graphMemoryPro";
function jsonOutput(title) {
    return {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
        presentationMeta: () => ({ title }),
    };
}
/** Mount the bounded Pro graph-read service beside the Community memory plugin. */
export function apply(ctx, input = {}) {
    const dbPath = input.dbPath ?? "~/.dsh/graph-memory/graph-memory.db";
    const store = new SqliteGraphSnapshotStore({
        dbPath,
        defaultNodeLimit: input.defaultNodeLimit,
        maxNodeLimit: input.maxNodeLimit,
        maxEdgeLimit: input.maxEdgeLimit,
        overviewTextLimit: input.overviewTextLimit,
        detailContentLimit: input.detailContentLimit,
    });
    const service = {
        getSnapshot: (request) => store.getSnapshot(request),
        getNodeDetail: (id) => store.getNodeDetail(id),
        getNavigationSnapshot: (request) => store.getNavigationSnapshot(request),
        getNavigationTermDetail: (id) => store.getNavigationTermDetail(id),
    };
    if (input.remoteEnabled ?? true) {
        new GraphMemoryProRemoteService(ctx, service);
    }
    else {
        ctx.effect(() => ctx.provide(GRAPH_MEMORY_PRO_SERVICE, service), "graph-memory-pro.service");
    }
    ctx.effect(() => () => { store.close(); }, "graph-memory-pro.close");
    if (input.modelToolsEnabled ?? true) {
        ctx.tools.register({
            name: "gm_graph_snapshot",
            description: "Return a bounded Graph Memory projection for graph visualization.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Optional keywords used to select graph nodes" },
                    nodeTypes: {
                        type: "array",
                        items: { type: "string", enum: ["TASK", "SKILL", "EVENT"] },
                    },
                    maxNodes: { type: "integer", minimum: 1 },
                },
                additionalProperties: false,
            },
            output: jsonOutput("Graph Memory graph snapshot"),
            execute: async (args) => JSON.stringify(service.getSnapshot(args)),
        });
        ctx.tools.register({
            name: "gm_graph_node",
            description: "Load the content of one Graph Memory node selected by its opaque id.",
            parameters: {
                type: "object",
                properties: { id: { type: "string", minLength: 1 } },
                required: ["id"],
                additionalProperties: false,
            },
            output: jsonOutput("Graph Memory node detail"),
            execute: async (args) => JSON.stringify(service.getNodeDetail(args.id)),
        });
        ctx.tools.register({
            name: "gm_navigation_snapshot",
            description: "Return a bounded projection of the live SPO navigation graph (gm_navigation_terms + gm_navigation_triples).",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Optional topic or term filter" },
                    maxNodes: { type: "integer", minimum: 1 },
                    maxEdges: { type: "integer", minimum: 1 },
                },
                additionalProperties: false,
            },
            output: jsonOutput("Graph Memory navigation snapshot"),
            execute: async (args) => JSON.stringify(service.getNavigationSnapshot(args)),
        });
        ctx.tools.register({
            name: "gm_navigation_term",
            description: "Load linked SPO triples, turn summaries, and bounded Q/A provenance for one navigation term id.",
            parameters: {
                type: "object",
                properties: { id: { type: "string", minLength: 1 } },
                required: ["id"],
                additionalProperties: false,
            },
            output: jsonOutput("Graph Memory navigation term detail"),
            execute: async (args) => JSON.stringify(service.getNavigationTermDetail(args.id)),
        });
    }
    ctx.logger.info(`[graph-memory-pro] DSH Pro Lite host active at ${dbPath}`);
}
