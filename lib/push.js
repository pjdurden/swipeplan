// Web Push without a library: VAPID signing (RFC 8292) and message encryption
// (RFC 8291, aes128gcm) on node:crypto. Keys and subscribed browsers live in
// the data folder, readable by the owner only.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA } = require('./store');

const KEYS_FILE = path.join(DATA, 'vapid.json');
const SUBS_FILE = path.join(DATA, 'push.json');
const MAX_DEVICES = 20;
// Push services want a way to reach whoever runs the sender; this names the project, not the user.
const CONTACT = 'https://github.com/pjdurden/swipeplan';

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(String(s ?? ''), 'base64url');
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();

function writePrivate(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let jwk = null;
function keys() {
  if (jwk) return jwk;
  if (fs.existsSync(KEYS_FILE)) return (jwk = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')));
  jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  writePrivate(KEYS_FILE, jwk);
  return jwk;
}
const publicKey = () => b64(Buffer.concat([Buffer.from([4]), unb64(keys().x), unb64(keys().y)]));

// "I am the server this browser subscribed to", signed for one push service.
function vapidHeader(endpoint, now = Date.now()) {
  const part = (o) => b64(JSON.stringify(o));
  const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.'
    + part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: CONTACT });
  const key = crypto.createPrivateKey({ key: keys(), format: 'jwk' });
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64(signature)}, k=${publicKey()}`;
}

// Encrypt for one browser. `fixed` exists so the RFC's worked example can be checked.
function encrypt(text, { p256dh, auth }, fixed = {}) {
  const browserKey = unb64(p256dh);
  const ecdh = crypto.createECDH('prime256v1');
  if (fixed.privateKey) ecdh.setPrivateKey(unb64(fixed.privateKey)); else ecdh.generateKeys();
  const ourKey = ecdh.getPublicKey();
  const salt = fixed.salt ? unb64(fixed.salt) : crypto.randomBytes(16);
  const ikm = hmac(hmac(unb64(auth), ecdh.computeSecret(browserKey)), 'WebPush: info\0', browserKey, ourKey, [1]);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, 'Content-Encoding: aes128gcm\0', [1]).subarray(0, 16);
  const nonce = hmac(prk, 'Content-Encoding: nonce\0', [1]).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return Buffer.concat([salt, recordSize, Buffer.from([ourKey.length]), ourKey, sealed]);
}

let subs = null;
const devices = () => (subs = subs || (fs.existsSync(SUBS_FILE) ? JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')) : []));
const saveDevices = (list) => writePrivate(SUBS_FILE, (subs = list));
const knows = (endpoint) => devices().some((d) => d.endpoint === endpoint);

function subscribe(raw) {
  const bad = () => { throw new Error('That is not a valid push subscription'); };
  const { endpoint, keys: k } = raw || {};
  if (typeof endpoint !== 'string' || endpoint.length > 2000 || !k) bad();
  let url;
  try { url = new URL(endpoint); } catch { bad(); }
  if (url.protocol !== 'https:' || unb64(k.auth).length !== 16) bad();
  // Reject a key that is not a real point now, not when the first message is due.
  try { encrypt('', k); } catch { bad(); }
  saveDevices([...devices().filter((d) => d.endpoint !== endpoint), { endpoint, keys: { p256dh: k.p256dh, auth: k.auth } }].slice(-MAX_DEVICES));
}
const unsubscribe = (endpoint) => saveDevices(devices().filter((d) => d.endpoint !== endpoint));

// Send to every browser. One the push service says is gone is forgotten.
async function send(message) {
  const text = JSON.stringify(message);
  const errors = [];
  let sent = 0;
  await Promise.all(devices().map(async (d) => {
    const { host } = new URL(d.endpoint);
    try {
      const r = await fetch(d.endpoint, { method: 'POST', body: encrypt(text, d.keys), signal: AbortSignal.timeout(15000),
        headers: { authorization: vapidHeader(d.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
          ttl: '86400', urgency: 'normal', topic: 'swipeplan' } });
      if (r.ok) sent++;
      else if (r.status === 404 || r.status === 410) unsubscribe(d.endpoint);
      else errors.push(`${host} answered ${r.status}`);
    } catch { errors.push(`Could not reach ${host}`); }
  }));
  return { sent, errors };
}

module.exports = { publicKey, vapidHeader, encrypt, subscribe, unsubscribe, knows, devices, send };
