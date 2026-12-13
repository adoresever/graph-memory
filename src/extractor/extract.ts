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


const EXTRACT_SYS = `你是对话历史导航抽取器：把本轮已完成对话提炼为一条高信息密度单句摘要、明确状态与具名导航三元组，供跨轮快速定位原始问答（原始消息是事实权威，本索引仅作导航线索）。

【证据边界】
- Previous Turn Summaries：仅用于还原「这个／上一个／它／按刚才方案」等代词指向的具体对象真名，本身属于更早轮次。
- Current Turn：本轮唯一事实来源，聚焦具体项目、模块、工具、实体、决策与结论，细则留给原始问答。

【推演与产出】
1. 核清实况：先结合 Previous Turn Summaries 还原代词指向，再对照 Current Turn 分清「本轮要做什么或定下什么」「哪些已落地」「哪些仍待推进」。
2. summary（必填）：用与用户一致的语言写成独立完整的一句话（六十字上下），写明具体对象真名、核心决定或结果状态。
3. outcome（必填）：按最终回答明确报告的实况选择 completed、partial、failed、informational、unknown 之一。
4. triples（必填数组，最多 8 条去重）：仅当本轮出现具体具名对象、模块／文件／工具关系、明确配置值或约束偏好时，从 summary 提炼 {subject, predicate, object}；subject 与 object 使用简洁稳定的核心名词短语、标识符或具体取值（如项目名、模块名、文件名、参数值），把动作、判定与结果状态留在 predicate、outcome 与 summary 中，使每个节点跨轮可直接复用；本轮纯寒暄或无明确具名关系时返回 []。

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
