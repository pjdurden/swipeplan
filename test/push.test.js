const { test, after, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('../test-support/fakes');

const data = tempDir();
process.env.SWIPEPLAN_DATA = data;
const push = require('../lib/push');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
after(() => fs.rmSync(data, { recursive: true, force: true }));

// A browser: makes a subscription and decrypts what it is sent, written from RFC 8188/8291.
function browser(endpoint) {
  const ecdh = crypto.createECDH('prime256v1');
  const mine = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const hkdf = (secret, salt, info, n) => Buffer.from(crypto.hkdfSync('sha256', secret, salt, info, n));
  return {
    subscription: { endpoint, keys: { p256dh: mine.toString('base64url'), auth: auth.toString('base64url') } },
    read(body) {
      const salt = body.subarray(0, 16), sender = body.subarray(21, 21 + body[20]), sealed = body.subarray(21 + body[20]);
      const ikm = hkdf(ecdh.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), mine, sender]), 32);
      const d = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
      d.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
      assert.strictEqual(plain.at(-1), 2);
      return JSON.parse(plain.subarray(0, -1));
    },
  };
}

test('encryption matches the worked example in RFC 8291', () => {
  const out = push.encrypt('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, { privateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', salt: 'DGv6ra1nlYgDCS1FRnbzlw' });
  assert.strictEqual(out.toString('hex'), Buffer.concat(['DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ'].map((s) => Buffer.from(s, 'base64url'))).toString('hex'));
});

test('the VAPID token verifies with the public key browsers are given', () => {
  const [, token, k] = /^vapid t=(\S+), k=(\S+)$/.exec(push.vapidHeader('https://push.example.com/send/abc?x=1', 1e12));
  const [head, claims, sig] = token.split('.');
  const raw = Buffer.from(k, 'base64url');
  assert.strictEqual(k, push.publicKey());
  assert.strictEqual(raw.length, 65);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(head + '.' + claims), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  const c = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.strictEqual(c.aud, 'https://push.example.com');
  assert.strictEqual(c.exp, 1e9 + 12 * 3600);
});

test('keys and devices are private files', () => {
  push.subscribe(browser('https://push.example.com/perm').subscription);
  for (const f of ['vapid.json', 'push.json']) assert.strictEqual(fs.statSync(path.join(data, f)).mode & 0o777, 0o600, f);
  push.unsubscribe('https://push.example.com/perm');
});

test('bad subscriptions are refused', () => {
  const ok = browser('https://push.example.com/1').subscription;
  for (const bad of [null, {}, { ...ok, endpoint: 'http://push.example.com/1' }, { ...ok, endpoint: 'nope' }, { ...ok, keys: { ...ok.keys, auth: 'AA' } },
    { ...ok, keys: { ...ok.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }]) assert.throws(() => push.subscribe(bad), /not a valid push subscription/);
  assert.strictEqual(push.devices().length, 0);
});

test('send reaches each device, forgets gone ones and reports failures', async () => {
  const b = Object.fromEntries(['ok', 'gone', 'down', 'angry'].map((n) => [n, browser(`https://${n}.example.com/x`)]));
  Object.values(b).forEach((x) => push.subscribe(x.subscription));
  push.subscribe(b.ok.subscription); // twice is still one device
  const got = [];
  globalThis.fetch = async (url, o) => {
    if (url.includes('down')) throw new Error('ECONNREFUSED');
    if (url.includes('ok')) got.push(o);
    return { ok: url.includes('ok'), status: url.includes('ok') ? 201 : url.includes('gone') ? 410 : 403 };
  };
  const r = await push.send({ title: 'Hi', body: 'é' });
  assert.strictEqual(r.sent, 1);
  assert.deepStrictEqual(r.errors.sort(), ['Could not reach down.example.com', 'angry.example.com answered 403']);
  assert.deepStrictEqual(b.ok.read(got[0].body), { title: 'Hi', body: 'é' });
  assert.strictEqual(got[0].headers['content-encoding'], 'aes128gcm');
  assert.ok(got[0].headers.ttl);
  assert.ok(!push.knows('https://gone.example.com/x') && push.knows('https://down.example.com/x'));
});
