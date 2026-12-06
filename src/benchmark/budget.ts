import { decisionRecordCostUsd, type PricingSnapshot } from "../providers/pricing.js";
import type { DecisionRecord } from "../types.js";

export type BenchmarkStopReason = "budget_exceeded" | "aborted";

export interface BudgetTrackerOptions {
  maxCostUsd?: number;
  pricing?: PricingSnapshot;
  initialSpentUsd?: number;
}

export function validateMaxCostUsd(value: number, label = "--max-cost-usd"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`);
  }
  return value;
}

export class BudgetTracker {
  readonly budgetUsd: number | undefined;
  private readonly pricing: PricingSnapshot | undefined;
  private _spentUsd: number;
  private _unpricedDecisions = 0;

  constructor(options: BudgetTrackerOptions = {}) {
    if (options.maxCostUsd !== undefined) {
      this.budgetUsd = validateMaxCostUsd(options.maxCostUsd);
      if (!options.pricing) {
        throw new Error("--max-cost-usd requires --pricing <path> so decision costs can be calculated");
      }
      if (options.pricing.currency !== "USD") {
        throw new Error(`--max-cost-usd requires a USD pricing snapshot (got ${options.pricing.currency})`);
      }
    }
    this.pricing = options.pricing;
    this._spentUsd = options.initialSpentUsd ?? 0;
  }

  get spentUsd(): number {
    return this._spentUsd;
  }

  get unpricedDecisions(): number {
    return this._unpricedDecisions;
  }

  isExceeded(): boolean {
    if (this.budgetUsd === undefined) return false;
    if (this._spentUsd <= 0) return false;
    const epsilon = Math.min(1e-12, this.budgetUsd * 1e-9);
    return this._spentUsd + epsilon >= this.budgetUsd;
  }

  recordDecision(record: DecisionRecord): boolean {
    if (!this.pricing) return false;
    const cost = decisionRecordCostUsd(record, this.pricing);
    if (cost === undefined) {
      this._unpricedDecisions += 1;
    } else {
      this._spentUsd += cost;
    }
    return this.isExceeded();
  }
}
