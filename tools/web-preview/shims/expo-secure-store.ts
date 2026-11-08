/** The web preview has no secure storage; runtime.ts uses AsyncStorage on web. Present only so imports resolve. */
export async function getItemAsync(): Promise<string | null> {
  return null;
}
export async function setItemAsync(): Promise<void> {}
export async function deleteItemAsync(): Promise<void> {}

/** Synchronous variants (used for the server address); the preview keeps them in localStorage. */
export function getItem(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`veltrix-preview-secure:${key}`) ?? null;
  } catch {
    return null;
  }
}
export function setItem(key: string, value: string): void {
  globalThis.localStorage?.setItem(`veltrix-preview-secure:${key}`, value);
}
