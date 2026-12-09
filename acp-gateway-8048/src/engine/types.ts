export type EngineKind = "acp" | "tui";

export interface ModelEngineRule { pattern: string; engine: EngineKind; }

export interface EngineSelectionResult {
  engine: EngineKind;
  source: "model_rule" | "account_override" | "default";
  matchedPattern?: string;
}
