import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import type { Scope } from '../safety/emergency-halt.ts';

/** What an emergency control can stop. Reading and observing the chain is never gated. */
export type GuardedOperation = 'WITHDRAWAL' | 'SIGNING' | 'INTERNAL_TRANSFER' | 'CREDIT';

export const ALL_GUARDED_OPERATIONS: readonly GuardedOperation[] = ['WITHDRAWAL', 'SIGNING', 'INTERNAL_TRANSFER', 'CREDIT'];

export interface OperationContext {
  readonly asset?: string;
  readonly network?: string;
  readonly walletId?: string;
}

/**
 * A gate answers one question: may this operation proceed right now? Implementations MUST fail closed:
 * if they cannot tell, they answer `true` (blocked). Callers treat a thrown error as blocked as well.
 */
export interface OperationGate {
  blocks(operation: GuardedOperation, context: OperationContext): boolean;
}

export class CustodyFrozenError extends Error {
  override readonly name = 'CustodyFrozenError';
}

/** Blocked when the gate says so or fails. A missing gate (`null`) means the caller was built without custody controls. */
export function isBlocked(gate: OperationGate | null | undefined, operation: GuardedOperation, context: OperationContext): boolean {
  if (gate === null || gate === undefined) return false;
  try {
    return gate.blocks(operation, context) !== false;
  } catch {
    return true;
  }
}

const scopes: Partial<Record<GuardedOperation, Scope>> = {
  CREDIT: 'DEPOSITS',
  WITHDRAWAL: 'PAYOUTS',
  SIGNING: 'PAYOUTS',
};

/** Require both the existing custody decision and the sandbox halt decision. */
export function withSandboxHalt(source: SandboxHaltSource, custody: OperationGate): OperationGate {
  return {
    blocks(operation, context) {
      const scope = scopes[operation];
      return isBlocked(custody, operation, context) || (scope !== undefined && !sandboxScopeOpen(source, scope));
    },
  };
}
