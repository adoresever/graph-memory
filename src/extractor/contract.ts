import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { TurnOutcome } from "../types.ts";

const EXTRACTION_OUTCOMES: TurnOutcome[] = [
  "completed", "partial", "failed", "informational", "unknown",
];

const OutcomeSchema = Type.String({
  enum: EXTRACTION_OUTCOMES,
  description: "Required final status of this completed dialogue turn.",
});

const NavigationTripleSchema = Type.Object({
  subject: Type.String({
    minLength: 1,
    description: "Short reusable entity, module, file, tool, or parameter anchor (not a full clause).",
  }),
  predicate: Type.String({
    minLength: 1,
    description: "Concise 2-6 word/char relation label.",
  }),
  object: Type.String({
    minLength: 1,
    description: "Short reusable entity, dependency, config key, or concrete value (keep pass/fail status in outcome/summary).",
  }),
}, { additionalProperties: false });

/**
 * Provider-facing extraction contract.
 *
 * Keep every required value at the top level. DSH's public ToolSchema does
 * not currently expose pi-ai constrained sampling, so custom OpenAI-compatible
 * routes receive an advisory schema. A flat shape and a single JSON `enum`
 * are followed more reliably across providers than nested required objects and
 * an `anyOf` of literals, while the runtime still validates every field.
 */
export const GRAPH_EXTRACTION_SCHEMA = Type.Object({
  summary: Type.String({
    minLength: 1,
    description: "Compact 25-50 char one-sentence index card starting with the concrete subject and new decision, root cause, or value.",
  }),
  outcome: OutcomeSchema,
  triples: Type.Array(NavigationTripleSchema, {
    description: "1-4 concise new-fact anchor triples (concrete entity -> relation -> entity/value); use [] for chitchat or pure recaps of prior turns.",
  }),
}, { additionalProperties: false });

export interface StructuredGraphExtraction {
  summary: string;
  outcome: TurnOutcome;
  triples: Array<{ subject: string; predicate: string; object: string }>;
}

export const GRAPH_EXTRACTION_TOOL_NAME = "submit_result";

export const GRAPH_EXTRACTION_TOOL = Object.freeze({
  name: GRAPH_EXTRACTION_TOOL_NAME,
  description: "Submit exactly the three required fields summary, outcome, and triples. Emit 0-5 concise anchor triples for cross-turn lookup, or [] when none apply. Emit no text.",
  parameters: GRAPH_EXTRACTION_SCHEMA,
});

/** Fail closed before normalization or persistence when the contract is incomplete. */
export function assertGraphExtractionContract(value: unknown): asserts value is StructuredGraphExtraction {
  if (Value.Check(GRAPH_EXTRACTION_SCHEMA, value)) {
    // TypeBox treats enum on Type.String as provider-facing metadata, so its
    // runtime string check alone does not enforce membership. Keep the flat
    // provider schema and reject unknown statuses at this shared boundary.
    if (!EXTRACTION_OUTCOMES.includes(value.outcome as TurnOutcome)) {
      throw new TypeError("graph extraction contract violation: /outcome: Expected a declared outcome");
    }
    return;
  }
  const errors = Array.from(Value.Errors(GRAPH_EXTRACTION_SCHEMA, value))
    .slice(0, 3)
    .map(error => `${error.path || "/"}: ${error.message}`)
    .join("; ");
  throw new TypeError(`graph extraction contract violation${errors ? `: ${errors}` : ""}`);
}
