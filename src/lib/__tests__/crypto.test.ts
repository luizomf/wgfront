import { afterEach, describe, expect, it, vi } from 'vitest';
import { isX25519Supported } from '../crypto';

afterEach(() => vi.restoreAllMocks());

describe('isX25519Supported', () => {
  it('is true where the browser makes X25519 keys', async () => {
    expect(await isX25519Supported()).toBe(true);
  });

  it('is false when Web Crypto exists but refuses X25519', async () => {
    vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValue(new Error('NotSupportedError'));
    expect(await isX25519Supported()).toBe(false);
  });
});
