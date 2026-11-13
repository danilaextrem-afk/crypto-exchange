import { useEffect, useState } from 'react';

import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { futuresEnabled, futuresEntryVisible } from './futuresModel';

/**
 * Whether to show the «Фьючерсы (ДЕМО)» entry: the server flag is on, or it is off but the user still
 * has open positions (the screen then works in «только закрытие» mode, nobody is locked in).
 */
export function useFuturesEntry(): boolean {
  const { state, config } = useAuth();
  const flagOn = futuresEnabled(config?.features);
  const signedIn = state.status === 'signedIn';
  const [open, setOpen] = useState(0);
  useEffect(() => {
    if (flagOn || !signedIn) {
      setOpen(0);
      return;
    }
    let live = true;
    api
      .futuresPositions()
      .then((list) => live && setOpen(list.length))
      .catch(() => live && setOpen(0));
    return () => {
      live = false;
    };
  }, [flagOn, signedIn]);
  return futuresEntryVisible(flagOn, open);
}
