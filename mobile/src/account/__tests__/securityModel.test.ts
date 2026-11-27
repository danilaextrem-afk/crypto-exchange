import { deviceName, sessionWhen } from '../securityModel';

describe('security: device names and times', () => {
  it('names the device in plain words', () => {
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36')).toBe('Chrome · Windows');
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15')).toBe('Safari · macOS');
    expect(deviceName('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 YaBrowser/24.1 Mobile Safari/537.36')).toBe('Яндекс Браузер · Android');
    expect(deviceName('Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0')).toBe('Firefox · Linux');
    expect(deviceName('okhttp/4.12.0')).toBe('Приложение VeltriX');
    expect(deviceName('veltrix-mobile/1.0 (iPhone; iOS 18)')).toBe('VeltriX для iPhone');
    expect(deviceName('')).toBe('Неизвестное устройство');
    expect(deviceName('curl/8.0')).toBe('curl/8.0');
  });

  it('says how recently the session was used', () => {
    const now = Date.UTC(2026, 10, 11, 12, 0, 0);
    const created = new Date(2026, 10, 1, 9, 0, 0).getTime();
    expect(sessionWhen({ createdAt: created, lastUsedAt: now - 30_000 }, now)).toBe('активен сейчас · вход 01.11.2026');
    expect(sessionWhen({ createdAt: created, lastUsedAt: now - 5 * 60_000 }, now)).toBe('активен 5 мин назад · вход 01.11.2026');
    expect(sessionWhen({ createdAt: created, lastUsedAt: now - 3 * 3_600_000 }, now)).toBe('активен 3 ч назад · вход 01.11.2026');
    expect(sessionWhen({ createdAt: created, lastUsedAt: now - 4 * 86_400_000 }, now)).toBe('активен 4 дн назад · вход 01.11.2026');
  });
});
