/** Shared by the server-backed switches because each write returns the entire settings snapshot. */
export function createSettingsWriteGate() {
  let owner: symbol | null = null;
  return {
    acquire(): (() => void) | null {
      if (owner !== null) return null;
      const token = Symbol();
      owner = token;
      return () => {
        if (owner === token) owner = null;
      };
    },
  };
}
