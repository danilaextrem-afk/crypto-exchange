import { DEFAULT_PANELS, isDefault, parsePanels, togglePanel } from '../terminalPanels';

describe('Phase 11 terminal panels', () => {
  it('stored settings are read; broken or unknown data falls back to the defaults', () => {
    expect(parsePanels(null)).toEqual(DEFAULT_PANELS);
    expect(parsePanels('not json')).toEqual(DEFAULT_PANELS);
    expect(parsePanels('{"book":false,"depth":true,"evil":"x","orders":"yes"}')).toEqual({ ...DEFAULT_PANELS, book: false, depth: true });
  });
  it('toggle and default check', () => {
    const next = togglePanel(DEFAULT_PANELS, 'formLeft');
    expect(next.formLeft).toBe(true);
    expect(isDefault(next)).toBe(false);
    expect(isDefault(togglePanel(next, 'formLeft'))).toBe(true);
  });
});
