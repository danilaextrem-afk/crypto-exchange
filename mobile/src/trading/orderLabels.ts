import type { DemoOrder } from '../api/contracts';

/** Status names shared by the trade screen, open orders and history. */
export const STATUS_LABEL: Record<DemoOrder['status'], string> = { NEW: 'Ожидает', FILLED: 'Исполнена', PARTIALLY_FILLED: 'Частично', CANCELLED: 'Отменена', REJECTED: 'Отклонена', EXPIRED: 'Истекла' };
