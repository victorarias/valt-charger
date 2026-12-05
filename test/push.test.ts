// Checks the Web Push encryption and VAPID signature against independent implementations:
// http_ece (the reference aes128gcm code behind the web-push library) and Node's own crypto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes, createPublicKey, verify } from 'node:crypto';
import ece from 'http_ece';
import { encrypt, newVapid, vapidAuthorization, b64url, unb64url } from '../src/push.ts';

const receiver = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, sub: { endpoint: 'https://push.example/x', keys: { p256dh: b64url(ecdh.getPublicKey()), auth: b64url(auth) } } };
};

for (const size of [0, 1, 100, 3000]) {
  test(`a ${size}-byte payload decrypts with the reference implementation`, async () => {
    const { ecdh, auth, sub } = receiver();
    const message = randomBytes(size);
    const body = await encrypt(sub, message);
    const plain = ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: ecdh, authSecret: auth });
    assert.deepEqual(plain, message);
  });
}

test('the VAPID token verifies with the public key it names, and carries the claims push services check', async () => {
  const vapid = await newVapid();
  const now = Date.UTC(2026, 0, 1);
  const header = await vapidAuthorization('https://web.push.apple.com/abc/def', vapid, 'https://charger.example', now);
  const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
  assert.equal(k, vapid.publicKey);
  const [h, c, s] = token.split('.');
  const claims = JSON.parse(Buffer.from(unb64url(c)).toString());
  assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: now / 1000 + 12 * 3600, sub: 'https://charger.example' });
  const raw = unb64url(vapid.publicKey);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33)) }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(unb64url(s))));
});
