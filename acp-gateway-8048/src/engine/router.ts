import { wildcardMatch } from '../accounts/model-binding';
import type { AccountRecord, GatewayConfig } from '../types';
import type { EngineSelectionResult, ModelEngineRule } from './types';

// Keep identical ordering to accounts/model-binding: ? affects literal and prefix,
// while the last tie-break counts only stars. Equal scores retain input order.
function specificity(pattern: string): number[] {
  let literals = 0;
  let stars = 0;
  let prefix = pattern.length;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*' || char === '?') {
      prefix = Math.min(prefix, i);
      if (char === '*') stars++;
    } else literals++;
  }
  return [Number(literals === pattern.length), literals, prefix, -stars];
}

export function resolveEngineForRequest({ model, account, config }: {
  model: string;
  account: AccountRecord;
  config: Pick<GatewayConfig, 'modelEngineRules' | 'defaultEngine'>;
}): EngineSelectionResult {
  let winner: ModelEngineRule | undefined;
  let best: number[] = [];
  for (const rule of config.modelEngineRules ?? []) {
    if (!wildcardMatch(rule.pattern, model)) continue;
    const score = specificity(rule.pattern);
    const difference = score.findIndex((value, i) => value !== best[i]);
    if (!winner || (difference >= 0 && score[difference]! > best[difference]!)) {
      winner = rule;
      best = score;
    }
  }
  if (winner) return { engine: winner.engine, source: 'model_rule', matchedPattern: winner.pattern };
  if (account.engineOverride === 'acp' || account.engineOverride === 'tui') {
    return { engine: account.engineOverride, source: 'account_override' };
  }
  return { engine: config.defaultEngine, source: 'default' };
}
