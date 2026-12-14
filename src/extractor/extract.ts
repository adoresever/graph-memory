/**
 * graph-memory
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 */

import type { GmConfig, ExtractionResult, GmTurnMemory } from "../types.ts";
import type { CompleteFn } from "../engine/llm.ts";
import { GRAPH_EXTRACTION_SCHEMA, assertGraphExtractionContract } from "./contract.ts";

/** Read only visible text from a host message already selected as a Q/A pair. */
export function normalizeExtractionContent(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value
    .filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === "object")
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => String(block.text))
    .join("\n");
  if (typeof value !== "object") return String(value);

  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") {
    return record.text;
  }
  if (record.content !== undefined) return normalizeExtractionContent(record.content);
  if (record.message !== undefined) return normalizeExtractionContent(record.message);
  return "";
}

// ─── 提取 System Prompt ─────────────────────────────────────────


const EXTRACT_SYS = `你是高密度对话导航索引器：完整原话已按原生轮号保存在会话日志中，你的职责是为本轮新增信息提炼一张紧凑导航卡片与极精炼的实体路标，让未来检索毫秒级跳回本轮原话。

【证据与增量边界】
- Previous Turn Summaries：前轮已建好索引的既定背景，仅用于把本轮代词（「它」「这个」「按刚才方案」）还原成对象真名，不重复给前轮旧结论再建路标。
- Current Turn：本轮唯一事实来源，只提炼本轮新增或变更的核心对象、决定、根因与关键参数值。

【四步推演】
1. 辨增量与真名：对照前轮摘要还原代词，分清哪些是本轮新增／变更的硬事实，哪些只是寒暄、致谢或对前轮的复述收尾。
2. 写 summary（必填，高密度电报体一句，约 25–50 字，与用户同语种）：以核心对象真名开头，直接写明本轮新增决定／根因／关键值（省去「用户问了…」「未做核验」等过程修饰壳子），让人扫一眼即决定是否按轮号回取原话。
3. 判 outcome（必填）：按最终回答明确呈现的客观结果选 completed、partial、failed、informational、unknown 之一。
4. 选 triples（必填数组，每轮通常 1–3 条、最多 4 条去重；纯寒暄或仅复述前轮时直接返回 []）：只挑未来聊到时最可能顺着跳回本轮的实体路标 {subject, predicate, object}——subject 必须是具体项目／服务／模块／文件／配置真名（如 OrderService、SQLite、TypeBox Value.Check），predicate 用 2–5 字短关系（如 发布端口、依赖、缺少、漏校验），object 只留可复用的依赖实体、技术专名或具体取值（如 9090、5000、enum、VPN Gate）；效果评价、成败状态、数量描述与因果展开全部留在 summary 与 outcome 中。

仅调用一次 submit_result 提交包含 summary、outcome、triples 三个顶层字段的 JSON。`;

// ─── 提取 User Prompt ───────────────────────────────────────────

const EXTRACT_USER = (
  msgs: string,
  priorTurns: GmTurnMemory[],
) =>
`<Previous Turn Summaries>
${priorTurns.length ? JSON.stringify(priorTurns.map(memory => memory.summary)) : "（无）"}

<Current Turn>
${msgs}`;

// ─── Extractor ────────────────────────────────────────────────

export class Extractor {
  constructor(private _cfg: GmConfig, private llm: CompleteFn) {}

  async extract(params: {
    messages: any[];
    priorTurns?: GmTurnMemory[];
  }): Promise<ExtractionResult> {
    const msgs = params.messages
      .map(m => `${m.role === "user" ? "用户" : m.role === "assistant" ? "回答" : String(m.role ?? "内容")}：${
        normalizeExtractionContent(m.content)
      }`).join("\n\n---\n\n");

    const raw = await this.llm(
      EXTRACT_SYS,
      EXTRACT_USER(msgs, params.priorTurns ?? []),
    );

    return this.parseExtract(raw);
  }

  private parseExtract(raw: string): ExtractionResult {
    try {
      // Graph extraction is a data contract, not an invitation for the host
      // to guess missing fields, normalize names, or repair a model claim.
      // Every host must emit exactly one JSON object matching the schema.
      const p = JSON.parse(raw.trim());
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        throw new TypeError("extraction root must be a JSON object");
      }
      assertGraphExtractionContract(p);
      // The provider schema is the only extraction gate. A plugin must not
      // infer, rewrite, or reject the model's graph semantics from node types,
      // wording, lifecycle claims, or relation direction.
      return {
        turn: { summary: p.summary, outcome: p.outcome },
        triples: p.triples.map(triple => ({ ...triple })),
      };
    } catch (err) {
      // Extraction output can contain private conversation facts. Report the
      // contract failure without copying model output into host logs.
      throw new Error(`[graph-memory] extraction parse failed: ${err}`);
    }
  }

}
