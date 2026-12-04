import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { EMPTY_PROGRESS, progressReducer, type EducationProgress, type ProgressAction } from './progress';
import { loadProgress, saveProgress } from './storage';

/** Progress kept on the device only (AsyncStorage). `ready` is false until the first read finishes. */
export function useEducationProgress(): { progress: EducationProgress; ready: boolean; dispatch: (action: ProgressAction) => void } {
  const [progress, rawDispatch] = useReducer(progressReducer, EMPTY_PROGRESS);
  const [ready, setReady] = useState(false);
  const touched = useRef(false);

  useEffect(() => {
    let alive = true;
    loadProgress()
      .then((state) => {
        // Changes made while loading win over the stored copy only if nothing was stored yet.
        if (alive && !touched.current) rawDispatch({ type: 'load', state });
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (ready && touched.current) saveProgress(progress).catch(() => undefined);
  }, [progress, ready]);

  const dispatch = useCallback((action: ProgressAction) => {
    touched.current = true;
    rawDispatch(action);
  }, []);

  return { progress, ready, dispatch };
}
