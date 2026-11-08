import { parseBackendUrl, serverAddressProblem } from '../config';

describe('server address typed in the app', () => {
  it('release builds accept only https; development may use http on the local network', () => {
    expect(serverAddressProblem('https://api.example.com', false)).toBe(null);
    expect(serverAddressProblem('http://192.168.1.5:8080', false)).toBe('Нужен защищённый адрес: https://…');
    expect(serverAddressProblem('http://192.168.1.5:8080', true)).toBe(null);
  });
  it('rejects empty and malformed addresses with a hint', () => {
    expect(serverAddressProblem('  ', false)).toContain('Введите адрес');
    expect(serverAddressProblem('https://exa mple.com', false)).toContain('не похож');
    expect(parseBackendUrl('https://api.example.com/')?.wsUrl).toBe('wss://api.example.com/ws');
  });
});
