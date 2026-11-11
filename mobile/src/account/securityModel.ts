/** Final release: plain-language names for the devices of «Устройства и сеансы». Pure, tested. */
import type { DeviceSessionView } from '../api/contracts';

/** «VeltriX для Android», «Chrome · Windows», … from what the device sent as its client name. */
export function deviceName(client: string): string {
  const c = client.trim();
  if (c === '') return 'Неизвестное устройство';
  if (/veltrix[- ]?(mobile|app)|okhttp|expo/i.test(c)) return /ios|iphone|ipad|cfnetwork|darwin/i.test(c) ? 'VeltriX для iPhone' : 'Приложение VeltriX';
  const browser = /edg\//i.test(c) ? 'Edge' : /opr\/|opera/i.test(c) ? 'Opera' : /yabrowser/i.test(c) ? 'Яндекс Браузер' : /firefox\//i.test(c) ? 'Firefox' : /chrome\//i.test(c) ? 'Chrome' : /safari\//i.test(c) ? 'Safari' : null;
  const os = /android/i.test(c) ? 'Android' : /iphone|ipad|ios/i.test(c) ? 'iOS' : /windows/i.test(c) ? 'Windows' : /mac os|macintosh/i.test(c) ? 'macOS' : /linux/i.test(c) ? 'Linux' : null;
  if (browser !== null || os !== null) return [browser, os].filter((v) => v !== null).join(' · ');
  return c.length > 40 ? `${c.slice(0, 40)}…` : c;
}

/** «активен 5 мин назад · вход 12.11.2026». */
export function sessionWhen(session: Pick<DeviceSessionView, 'createdAt' | 'lastUsedAt'>, now: number): string {
  const ago = Math.max(0, now - session.lastUsedAt);
  const active = ago < 120_000 ? 'активен сейчас' : ago < 3_600_000 ? `активен ${Math.round(ago / 60_000)} мин назад` : ago < 86_400_000 ? `активен ${Math.round(ago / 3_600_000)} ч назад` : `активен ${Math.round(ago / 86_400_000)} дн назад`;
  const d = new Date(session.createdAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${active} · вход ${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}
