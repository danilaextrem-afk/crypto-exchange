const R = (globalThis as unknown as { React: { createElement: (t: unknown, p: unknown) => unknown; Fragment: unknown } }).React;
export const Fragment = R.Fragment;
export function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
  return R.createElement(type, key === undefined ? props : { ...props, key });
}
export const jsxs = jsx;
