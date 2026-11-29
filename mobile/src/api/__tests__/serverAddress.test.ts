import { parseBackendUrl } from '../config';

describe('configured backend URL', () => {
  it('uses secure HTTP and WebSocket endpoints for the configured HTTPS address', () => {
    expect(parseBackendUrl(' https://api.example.com/ ')).toEqual({
      apiUrl: 'https://api.example.com',
      wsUrl: 'wss://api.example.com/ws',
      marketDataUrl: 'https://api.example.com/v1/cg',
    });
  });
  it('supports a local HTTP endpoint for developer builds', () => {
    expect(parseBackendUrl('http://192.168.1.5:8080')?.wsUrl).toBe('ws://192.168.1.5:8080/ws');
  });
  it('rejects missing and malformed URLs', () => {
    expect(parseBackendUrl('  ')).toBe(null);
    expect(parseBackendUrl('https://exa mple.com')).toBe(null);
    expect(parseBackendUrl('https://user:password@example.com')).toBe(null);
  });
});
