import type { DashboardErrorKind } from './types';

export class DashboardDataError extends Error {
  readonly kind: DashboardErrorKind;
  readonly status: number | null;

  constructor(kind: DashboardErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = 'DashboardDataError';
    this.kind = kind;
    this.status = status;
  }
}

export function toErrorKind(error: unknown): DashboardErrorKind {
  return error instanceof DashboardDataError ? error.kind : 'unknown';
}

/** Понятное пользователю сообщение. */
export function describeError(kind: DashboardErrorKind): string {
  switch (kind) {
    case 'network':
      return 'Нет соединения с интернетом или сервер недоступен.';
    case 'timeout':
      return 'Сервер слишком долго отвечает.';
    case 'rate_limit':
      return 'CoinGecko временно ограничил число запросов. Подождите минуту и обновите экран.';
    case 'server':
      return 'Сервис CoinGecko временно недоступен.';
    case 'http':
      return 'Сервис данных вернул ошибку.';
    case 'invalid_data':
      return 'Получены некорректные данные.';
    default:
      return 'Не удалось получить данные.';
  }
}
