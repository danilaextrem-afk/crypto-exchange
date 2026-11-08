/** Тёмная палитра дашборда. Модуль самодостаточен; при желании значения можно заменить токенами темы приложения. */
export const dashboardColors = {
  background: '#0B0E14',
  surface: '#141922',
  surfaceElevated: '#1B2230',
  border: '#262E3D',
  textPrimary: '#F3F6FB',
  textSecondary: '#8A94A6',
  textDisabled: '#566074',
  positive: '#2EDC8A',
  positiveSoft: 'rgba(46, 220, 138, 0.14)',
  negative: '#FF5C6C',
  negativeSoft: 'rgba(255, 92, 108, 0.14)',
  neutralSoft: 'rgba(138, 148, 166, 0.16)',
  warning: '#F5B544',
  warningSoft: 'rgba(245, 181, 68, 0.12)',
  accent: '#6C8CFF',
} as const;

export const dashboardSpacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const dashboardRadius = { sm: 10, md: 14, lg: 20, pill: 999 } as const;
