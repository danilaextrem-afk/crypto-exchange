import { applyKey } from '../numpadModel';

describe('numpad: typing an amount without the system keyboard', () => {
  it('digits append; a leading zero is replaced', () => {
    expect(applyKey('', '1')).toBe('1');
    expect(applyKey('0', '5')).toBe('5');
    expect(applyKey('12', '3')).toBe('123');
  });
  it('one comma only; a comma first becomes «0,»', () => {
    expect(applyKey('', ',')).toBe('0,');
    expect(applyKey('0,', ',')).toBe('0,');
    expect(applyKey('1.5', ',')).toBe('1.5');
    expect(applyKey('0,', '0')).toBe('0,0');
  });
  it('backspace removes the last character', () => {
    expect(applyKey('0,01', 'back')).toBe('0,0');
    expect(applyKey('', 'back')).toBe('');
  });
});
