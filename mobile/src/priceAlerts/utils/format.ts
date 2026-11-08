/** Разбор числа из строки: точка и запятая, без минуса, букв и экспоненты. */
export function parseDecimalInput(raw: string): number | null {
  const s = raw.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Число -> строка для поля ввода без экспоненциальной записи. */
export function toInputString(n: number): string {
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 12 });
}

export function formatMoney(value: number, currency = 'usd'): string {
  const abs = Math.abs(value);
  const maxFrac = abs === 0 ? 2 : abs < 0.01 ? 8 : abs < 1 ? 6 : 2;
  const minFrac = Math.min(2, maxFrac);
  try {
    // Доллары — как на остальных экранах VeltriX: «$60 000,00»; другие валюты — по правилам ru-RU.
    if (currency.toLowerCase() === 'usd') {
      const number = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac }).format(abs);
      return `${value < 0 ? '−' : ''}$${number}`;
    }
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: currency.toUpperCase(),
      minimumFractionDigits: minFrac,
      maximumFractionDigits: maxFrac,
    }).format(value);
  } catch {
    // Не-ISO валюты CoinGecko (btc, eth) или отсутствие Intl.
    return `${value.toFixed(maxFrac)} ${currency.toUpperCase()}`;
  }
}

export function formatDateTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(timestamp).toISOString();
  }
}
