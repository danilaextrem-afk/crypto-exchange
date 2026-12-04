/** Final release — admin panel: words and rules shown to staff. Pure, tested. */
import type { AdminTicketView, StaffPermission, StaffRole } from '../api/contracts';

export const ROLE_LABEL: Record<StaffRole, string> = { support: 'Поддержка', moderator: 'Модератор', admin: 'Администратор' };
export const PROGRESS_LABEL: Record<AdminTicketView['progress'], string> = { open: 'Новое', in_progress: 'В работе', resolved: 'Решено' };
export const PRIORITY_LABEL: Record<AdminTicketView['priority'], string> = { low: 'Низкий', normal: 'Обычный', high: 'Высокий', urgent: 'Срочно' };

export type AdminTab = 'overview' | 'users' | 'tickets' | 'flags' | 'security';

/** Only the sections this staff member can use are shown (the server refuses the rest anyway). */
export function visibleTabs(permissions: readonly StaffPermission[]): AdminTab[] {
  const has = (p: StaffPermission) => permissions.includes(p);
  const tabs: AdminTab[] = [];
  if (has('overview.read')) tabs.push('overview');
  if (has('users.read')) tabs.push('users');
  if (has('tickets.read')) tabs.push('tickets');
  if (has('overview.read')) tabs.push('flags');
  if (has('security.read')) tabs.push('security');
  return tabs;
}

export const TAB_LABEL: Record<AdminTab, string> = { overview: 'Обзор', users: 'Пользователи', tickets: 'Обращения', flags: 'Флаги', security: 'Журнал' };

/** Human words for the audit events staff see most. Unknown events are shown as they are. */
const EVENT_LABEL: Record<string, string> = {
  'auth.login': 'Вход',
  'auth.login_failed': 'Неудачный вход',
  'auth.login_locked': 'Вход заблокирован после неудач',
  'auth.login_suspended': 'Попытка входа в приостановленный аккаунт',
  'auth.mfa_enabled': 'Включён двухфакторный вход',
  'auth.mfa_disabled': 'Выключен двухфакторный вход',
  'auth.mfa_failed': 'Неверный код второго шага',
  'auth.mfa_locked': 'Второй шаг заблокирован',
  'auth.mfa_recovery_used': 'Вход по коду восстановления',
  'auth.password_changed': 'Смена пароля',
  'account.deleted': 'Аккаунт удалён',
  'admin.access_denied': 'Отказ в доступе к панели',
  'admin.role_changed': 'Изменены роли',
  'admin.user_suspended': 'Аккаунт приостановлен',
  'admin.user_restored': 'Аккаунт восстановлен',
  'admin.sessions_revoked': 'Сеансы завершены администратором',
  'admin.flag_changed': 'Изменён флаг',
  'admin.ticket_updated': 'Обновлено обращение',
  'accounting.mismatch': 'Книги учёта не сходятся',
  'liquidity.quality': 'Изменилось качество цены',
  'liquidity.order_blocked': 'Заявка задержана проверкой цены',
};

export function eventLabel(event: string): string {
  return EVENT_LABEL[event] ?? event;
}

/** Events that need attention are marked. */
export function eventTone(event: string): 'negative' | 'warning' | 'neutral' {
  if (/mismatch|locked|suspended|access_denied/.test(event)) return 'negative';
  if (/failed|disabled|order_blocked|recovery_used/.test(event)) return 'warning';
  return 'neutral';
}

/** The next set of roles after switching one on or off. */
export function toggleRole(roles: readonly StaffRole[], role: StaffRole): StaffRole[] {
  return roles.includes(role) ? roles.filter((r) => r !== role) : [...roles, role].sort();
}
