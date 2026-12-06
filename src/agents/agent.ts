import type { AgentDecision, DecisionSample, GameAgent } from "../types.js";
import type { LiveDecisionDiagnostics } from "../live/events.js";
import type { ProviderCallRecord } from "../providers/types.js";

export interface MahjongAgent {
  readonly id: string;
  decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision>;
  close?(): Promise<void>;
}

export interface GameAgentWithMetadata extends GameAgent {
  lastMetadata: Record<string, unknown> | undefined;
  lastUsage: { inputTokens?: number; outputTokens?: number } | undefined;
  lastProviderCalls?: ProviderCallRecord[] | undefined;
  /** Live-only diagnostics; never copied into GameDecisionRecord automatically. */
  lastDiagnostics?: LiveDecisionDiagnostics | undefined;
}
