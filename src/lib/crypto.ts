import type { KeyPair } from './types';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function generatePresharedKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  if (!bytes.some((byte) => byte !== 0)) throw new Error('Não foi possível gerar uma PSK segura. Tente novamente.');
  return toBase64(bytes);
}

export async function generateKeyPair(): Promise<KeyPair> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'X25519' },
    true,
    ['deriveBits'],
  );

  if (!('privateKey' in keyPair)) {
    throw new Error('X25519 did not return a key pair.');
  }

  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
  const privateBytes = new Uint8Array(pkcs8).slice(16, 48);

  const rawPublic = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const publicBytes = new Uint8Array(rawPublic);

  return {
    privateKey: toBase64(privateBytes),
    publicKey: toBase64(publicBytes),
  };
}

/** Older browsers have Web Crypto but refuse this algorithm, so ask for a key. */
export async function isX25519Supported(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    return true;
  } catch {
    return false;
  }
}
