/** Applies one numpad key to a decimal string: digits, one comma, backspace. */
export function applyKey(value: string, key: string): string {
  if (key === 'back') return value.slice(0, -1);
  if (key === ',') {
    if (value.includes(',') || value.includes('.')) return value;
    return value === '' ? '0,' : `${value},`;
  }
  if (value === '0') return key;
  return `${value}${key}`.slice(0, 24);
}
