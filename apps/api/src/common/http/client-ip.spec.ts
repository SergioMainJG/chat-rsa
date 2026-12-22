import { parseTrustedProxies, resolveClientIp } from './client-ip.js';

describe('resolveClientIp', () => {
  const proxies = parseTrustedProxies(' 10.0.0.1 , ::1 ,');

  it('uses the peer when it is not a trusted proxy, whatever CF-Connecting-IP says', () => {
    expect(resolveClientIp('::ffff:192.0.2.7', '203.0.113.9', proxies)).toBe('192.0.2.7');
  });

  it('uses a valid CF-Connecting-IP sent by a trusted proxy', () => {
    expect(resolveClientIp('::ffff:10.0.0.1', ' 203.0.113.9 ', proxies)).toBe('203.0.113.9');
    expect(resolveClientIp('::1', '2001:db8::5', proxies)).toBe('2001:db8::5');
  });

  it('falls back to the peer when a trusted proxy sends no or an invalid CF-Connecting-IP', () => {
    expect(resolveClientIp('10.0.0.1', null, proxies)).toBe('10.0.0.1');
    expect(resolveClientIp('10.0.0.1', 'not-an-ip', proxies)).toBe('10.0.0.1');
    expect(resolveClientIp('10.0.0.1', ['203.0.113.9'], proxies)).toBe('10.0.0.1');
  });

  it('trusts nobody when TRUSTED_PROXY_IPS is unset', () => {
    expect(resolveClientIp('10.0.0.1', '203.0.113.9', parseTrustedProxies())).toBe('10.0.0.1');
  });
});
