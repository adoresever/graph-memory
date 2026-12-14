# Graph Memory Pro Lite：DSH 插件化第一阶段

这一目录不是新的桌面产品，而是 Graph Memory 面向 DeepSeek Harness 的可选 Pro 插件层。它与 Community 插件共用 SQLite 数据库，通过 Host 侧服务输出有上限的图快照，为后续分屏画布和受控拖拽提供稳定接口。

## 当前已经实现

- `SqliteGraphSnapshotStore` 同时支持两套只读投影（均直读 Community SQLite，不要求 Neo4j）：
  - **实时导航图快照（推荐，`1.6.0` 新增，解 #121）**：`getNavigationSnapshot()` 与 `getNavigationTermDetail()` 直接读取持续增长的 `gm_navigation_terms` + `gm_navigation_triples` + `gm_turn_memories`，并支持按词项溯源到对应轮次摘要与精确原话；
  - **旧版概念图快照（向后兼容）**：`getSnapshot()` 与 `getNodeDetail()` 仅覆盖 legacy `gm_nodes` / `gm_edges` 表。
- `GraphMemoryProHostApi` 不暴露数据库连接、SQL、Cypher 或凭据；概览快照限制节点数、边数与文本长度，不泄露会话标识。
- `graph-memory/pro/dsh` 提供 DSH Host 插件，并注册 `gm_navigation_snapshot`、`gm_navigation_term`（实时导航图）以及 `gm_graph_snapshot`、`gm_graph_node`（legacy 概念图）。
- `GraphMemoryProRemoteService` 通过 Typert 暴露只读 `snapshot/detail`，Client 不能绕过 Host 直接查询数据库。
- `dsh-pro/` 是独立的 `graph-memory-pro-dsh` bundle，在 DSH Web 侧边栏注册只读快照视图。
- Cordis disposer 会同时撤销 Host 服务并关闭它拥有的 SQLite 连接。

## 本地试运行

先安装当前 Graph Memory bundle，使 DSH profile 可以解析 `graph-memory` 包：

```bash
dsh plugin --profile web add git+https://github.com/adoresever/graph-memory.git
```

然后用 Pro Lite overlay 启动：

```bash
dsh --profile web \
  --patch ~/.dsh/profiles/web/node_modules/graph-memory/cordis.pro-lite.patch.yml
```

Community 插件使用 Node 内置 SQLite，不需要授权第三方原生构建脚本。开发源码也可以直接把 `--patch` 指向仓库中的 `cordis.pro-lite.patch.yml`。

Community 插件和 Pro Lite 默认读取同一个文件：

```text
~/.dsh/graph-memory/graph-memory.db
```

启动后可在模型工具列表中看到：

- `gm_navigation_snapshot`：读取实时增长的 SPO 导航图快照（支持 `query`、`communityId`、`maxNodes`、`maxEdges`）。
- `gm_navigation_term`：选中一个导航词项后，按 opaque id 读取关联三元组与溯源轮次摘要。
- `gm_graph_snapshot` / `gm_graph_node`：兼容读取 legacy `gm_nodes`/`gm_edges` 概念图。

## 与旧 Pro 的关系

旧 `desktop-2.0` 分支将 OpenClaw SDK、HTTP CRUD、Neo4j、GDS 和 Neovis 绑定为一个整体。本阶段只迁移宿主无关的图数据能力，不迁移以下实现：

- 不把 Neo4j URI、用户名或密码返回浏览器。
- 不允许前端提交任意 SQL 或 Cypher。
- 不要求用户为基础图谱安装数据库服务。
- 不把 OpenClaw HTTP route 当作 DSH Client API。

Neo4j 后续可实现为 `GraphSnapshotStore` 的可选 provider。无论选择 SQLite 还是 Neo4j，DSH Client 只消费相同的 `GraphSnapshot`。

## 下一阶段

1. 将当前卡片式快照升级成可缩放的 2D/3D 图谱，但继续消费同一个 `GraphSnapshot`。
2. 拖拽只传递节点 id 和动作意图，由 Host 校验后写入可见、可撤销的 session context。
3. 发布独立 bundle，使远程安装命令成为：

```bash
dsh plugin --profile web add graph-memory-pro-dsh
```

独立 bundle 已在 `dsh-pro/` 中实现并通过本地安装验证，但尚未发布到 npm。
