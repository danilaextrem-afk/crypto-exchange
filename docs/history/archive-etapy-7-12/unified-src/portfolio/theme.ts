/**
 * Локальные токены дизайна этапа 9 (тёмная тема).
 * При объединении с проектом замените значения на цвета вашей темы.
 */
export const portfolioTheme = {
  colors: {
    background: '#0D1220',
    surface: '#151B2D',
    surfaceRaised: '#1C2440',
    border: '#252E4A',
    text: '#E8ECF6',
    textMuted: '#8A93AD',
    accent: '#6C8CFF',
    onAccent: '#0D1220',
    gain: '#2FD08A',
    loss: '#FF5C6C',
    warning: '#F2B84B',
    overlay: 'rgba(5, 8, 16, 0.72)',
  },
  radius: { sm: 8, md: 14, lg: 20 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
} as const;

export type PortfolioTheme = typeof portfolioTheme;
