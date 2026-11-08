/**
 * Numbers inside Russian texts the server writes for people (notification titles and bodies), in
 * the app's house style: no-break space between thousands, comma before the fraction, truncated
 * (never rounded up): «60060.519» → «60 060,51». Values in API fields stay plain decimal strings.
 */
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

export function formatAmountRu(value: string | null | undefined, maxFraction = 2): string {
  if (value === null || value === undefined || !DECIMAL_RE.test(value)) return '—';
  const negative = value.startsWith('-');
  const [rawWhole = '0', rawFraction = ''] = (negative ? value.slice(1) : value).split('.');
  const whole = rawWhole.replace(/^0+(?=\d)/, '');
  const fraction = rawFraction.slice(0, Math.max(0, maxFraction)).replace(/0+$/, '');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const zero = /^0*$/.test(whole) && fraction === '';
  return `${negative && !zero ? '−' : ''}${grouped}${fraction === '' ? '' : `,${fraction}`}`;
}
