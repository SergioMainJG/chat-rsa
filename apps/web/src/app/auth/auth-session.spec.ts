import { clearSessionHint } from './auth-session';

function writtenCookies(protocol?: string): string[] {
  const written: string[] = [];
  vi.spyOn(Document.prototype, 'cookie', 'set').mockImplementation((value: string) => {
    written.push(value);
  });
  if (protocol === undefined) {
    clearSessionHint();
  } else {
    clearSessionHint(protocol);
  }
  return written;
}

describe('clearSessionHint', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('expires the hint cookie with Secure over HTTPS', () => {
    expect(writtenCookies('https:')).toEqual(['chat_rsa_session_hint=; Path=/; Max-Age=0; SameSite=Strict; Secure']);
  });

  it('keeps expiring it without Secure over plain HTTP (local development)', () => {
    expect(writtenCookies('http:')).toEqual(['chat_rsa_session_hint=; Path=/; Max-Age=0; SameSite=Strict']);
  });

  it('reads the protocol of the current page by default', () => {
    expect(writtenCookies()).toEqual([
      `chat_rsa_session_hint=; Path=/; Max-Age=0; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`,
    ]);
  });
});
