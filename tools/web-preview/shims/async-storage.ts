/** AsyncStorage stand-in: this browser's localStorage when available, otherwise memory. */
const memory = new Map<string, string>();
const PREFIX = 'veltrix-preview:';
function ls(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}
const AsyncStorage = {
  async getItem(key: string): Promise<string | null> {
    try { const v = ls()?.getItem(PREFIX + key); if (v !== null && v !== undefined) return v; } catch { /* fall back */ }
    return memory.get(key) ?? null;
  },
  async setItem(key: string, value: string): Promise<void> {
    memory.set(key, value);
    try { ls()?.setItem(PREFIX + key, value); } catch { /* memory only */ }
  },
  async removeItem(key: string): Promise<void> {
    memory.delete(key);
    try { ls()?.removeItem(PREFIX + key); } catch { /* memory only */ }
  },
};
export default AsyncStorage;
