import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';

import type { ExchangeAvailability, ExchangeCapability } from '../api/client';
import { api } from '../api/runtime';
import { getSpotAccess } from './spotAvailability';

type Status = { state: 'loading' } | { state: 'unconfirmed' } | { state: 'ready'; availability: ExchangeAvailability };

export function useExchangeAvailability() {
  const [status, setStatus] = useState<Status>({ state: 'loading' });
  const request = useRef<AbortController | null>(null);

  const retry = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus({ state: 'loading' });
    void api.exchangeAvailability(controller.signal).then(
      (availability) => {
        if (!controller.signal.aborted) setStatus({ state: 'ready', availability });
      },
      () => {
        if (!controller.signal.aborted) setStatus({ state: 'unconfirmed' });
      },
    );
  }, []);

  useFocusEffect(useCallback(() => {
    retry();
    return () => request.current?.abort();
  }, [retry]));

  return { status, retry };
}

export function exchangeStatusLabel(status: Status, capability: ExchangeCapability): string {
  if (status.state === 'loading') return 'Проверяем статус…';
  if (status.state === 'unconfirmed') return 'Статус недоступен';
  const entry = status.availability[capability];
  if (capability === 'spot' && getSpotAccess(entry) === 'maintenance') return 'Технические работы';
  if (entry?.state === 'AVAILABLE') return capability === 'spot' ? 'Тестовый спот доступен' : 'Требуется обновление клиента';
  return entry?.state === 'CLOSED' ? 'Закрыто' : 'Статус недоступен';
}
