import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { fromBase64Url, keyPairFromSeed, toBase64Url } from '../shared/ticket-token';

/**
 * Clave Ed25519 del titular, generada EN el teléfono la primera vez y guardada en
 * SecureStore (Keychain en iOS, Keystore en Android). La clave privada nunca se
 * transmite: al servidor solo viaja la pública, que queda dentro del certificado firmado.
 */
const KEY = 'holder.ed25519.seed.v1';
let cached: { secretKey: Uint8Array; publicKey: Uint8Array; publicKeyB64: string } | null = null;

export async function getHolderKey() {
  if (cached) return cached;
  let seedB64 = await SecureStore.getItemAsync(KEY, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  if (!seedB64) {
    seedB64 = toBase64Url(Crypto.getRandomBytes(32));
    await SecureStore.setItemAsync(KEY, seedB64, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  }
  const kp = keyPairFromSeed(fromBase64Url(seedB64));
  cached = { secretKey: kp.secretKey, publicKey: kp.publicKey, publicKeyB64: toBase64Url(kp.publicKey) };
  return cached;
}
