/**
 * Локальная тема модуля. Цвета — нейтральные значения по умолчанию, а НЕ токены VeltriX
 * (проекта этапов 1–9 у модуля нет). При подключении передайте свою тему через
 * проп `theme` экрана ConverterScreen.
 */
export interface ConverterTheme {
  background: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentText: string;
  danger: string;
  dangerSurface: string;
  warning: string;
  warningSurface: string;
  overlay: string;
}

export const DARK_THEME: ConverterTheme = {
  background: '#0B0F1A',
  surface: '#141A2A',
  surfaceAlt: '#1D2540',
  border: '#27314D',
  text: '#F2F5FF',
  textSecondary: '#A9B2CC',
  textMuted: '#6F7A99',
  accent: '#4C8DFF',
  accentText: '#FFFFFF',
  danger: '#FF7B7B',
  dangerSurface: '#3A1D26',
  warning: '#FFC266',
  warningSurface: '#3A2F18',
  overlay: 'rgba(0,0,0,0.55)',
};

export const LIGHT_THEME: ConverterTheme = {
  background: '#F4F6FB',
  surface: '#FFFFFF',
  surfaceAlt: '#EBEFF8',
  border: '#DCE2F0',
  text: '#10162B',
  textSecondary: '#51597A',
  textMuted: '#8189A5',
  accent: '#2F6FEB',
  accentText: '#FFFFFF',
  danger: '#C92A2A',
  dangerSurface: '#FDECEC',
  warning: '#9A6200',
  warningSurface: '#FFF3DC',
  overlay: 'rgba(16,22,43,0.35)',
};

export function resolveTheme(
  scheme: 'light' | 'dark' | null | undefined,
  override?: Partial<ConverterTheme>,
): ConverterTheme {
  const base = scheme === 'light' ? LIGHT_THEME : DARK_THEME;
  return override ? { ...base, ...override } : base;
}
