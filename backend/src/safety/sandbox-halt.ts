import type { EmergencyHalt, Scope } from './emergency-halt.ts';

/** The sandbox operator supplies the current verified policy on each decision. */
export type SandboxHaltSource = () => Pick<EmergencyHalt, 'isOpen'> | null;

export function sandboxScopeOpen(source: SandboxHaltSource | undefined, scope: Scope): boolean {
  if (source === undefined) return true;
  try {
    return source()?.isOpen(scope) === true;
  } catch {
    return false;
  }
}

