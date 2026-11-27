/**
 * Phase 11: «Настраиваемые панели» of the desktop terminal — which panels are shown and on which
 * side the order form sits. Pure model (tested in Node); the screen stores it on the device.
 * The chart and the order form are always shown: a terminal without them can not trade.
 */
export type PanelId = 'book' | 'orders' | 'account' | 'depth' | 'sources';

export interface TerminalPanels {
  readonly book: boolean;
  readonly orders: boolean;
  readonly account: boolean;
  /** The market depth chart under the chart. */
  readonly depth: boolean;
  /** Phase 12: where the price comes from — the execution feed and the reference venues. */
  readonly sources: boolean;
  /** Order form on the left instead of the right. */
  readonly formLeft: boolean;
}

export const DEFAULT_PANELS: TerminalPanels = { book: true, orders: true, account: true, depth: false, sources: false, formLeft: false };

export const PANEL_LABEL: Record<PanelId | 'formLeft', string> = {
  book: 'Стакан и сделки',
  orders: 'Заявки',
  account: 'Демо-счёт',
  depth: 'Глубина рынка',
  sources: 'Источники цен',
  formLeft: 'Форма слева',
};

export const PANELS_KEY = 'veltrix.terminal.panels.v1';

/** Reads what was stored; anything unknown or broken falls back to the defaults. */
export function parsePanels(raw: string | null): TerminalPanels {
  if (raw === null) return DEFAULT_PANELS;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value !== 'object' || value === null) return DEFAULT_PANELS;
    const pick = (key: keyof TerminalPanels) => (typeof value[key] === 'boolean' ? (value[key] as boolean) : DEFAULT_PANELS[key]);
    return { book: pick('book'), orders: pick('orders'), account: pick('account'), depth: pick('depth'), sources: pick('sources'), formLeft: pick('formLeft') };
  } catch {
    return DEFAULT_PANELS;
  }
}

export function togglePanel(panels: TerminalPanels, key: keyof TerminalPanels): TerminalPanels {
  return { ...panels, [key]: !panels[key] };
}

export function isDefault(panels: TerminalPanels): boolean {
  return (Object.keys(DEFAULT_PANELS) as (keyof TerminalPanels)[]).every((k) => panels[k] === DEFAULT_PANELS[k]);
}
