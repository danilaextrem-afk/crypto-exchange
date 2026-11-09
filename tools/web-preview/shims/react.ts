// Uses the React UMD build loaded from cdnjs before this bundle.
type ReactGlobal = typeof import('react');
const R = (globalThis as unknown as { React: ReactGlobal }).React;
export const {
  useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, useContext, useId, useSyncExternalStore, useImperativeHandle, useReducer,
  createContext, Fragment, createElement, cloneElement, memo, forwardRef, Children, isValidElement,
} = R;
export default R;
