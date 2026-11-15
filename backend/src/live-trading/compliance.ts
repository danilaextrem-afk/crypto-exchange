/**
 * Thin adapter to the compliance layer (src/compliance): the ComplianceGate port is defined there
 * (synchronous, never throws, default wiring DENIES). LIVE asks it before every live action and passes
 * its PUBLIC reasons (toPublicReasons: no AML tipping-off) through in the 403.
 */
import type { ComplianceAction, ComplianceGate, PublicDenyReason } from '../compliance/index.ts';
import { DenyAllGate, toPublicReasons } from '../compliance/index.ts';
import type { LiveCategory } from './types.ts';

export type { ComplianceAction, ComplianceGate, PublicDenyReason };
export { DenyAllGate };

export function tradeAction(category: LiveCategory): ComplianceAction {
  return category === 'spot' ? 'live.trade_spot' : 'live.trade_derivatives';
}

/** Evaluates the gate; null = allowed, otherwise the public reasons. */
export function complianceRefusal(gate: ComplianceGate, userId: string, action: ComplianceAction, ip: string | null): PublicDenyReason[] | null {
  let decision;
  try {
    decision = gate.evaluate(userId, action, { ip });
  } catch {
    return ['LIVE_TRADING_DISABLED'];
  }
  return decision.allowed === true ? null : toPublicReasons(decision.reasons);
}
