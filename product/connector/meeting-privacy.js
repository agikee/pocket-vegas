import {createCipheriv,createDecipheriv,createPrivateKey,createPublicKey,diffieHellman,
  generateKeyPairSync,hkdfSync,randomBytes} from 'node:crypto';

export function newMeetingKey() {
  const {privateKey,publicKey} = generateKeyPairSync('x25519');
  return {privateKey:privateKey.export({type:'pkcs8',format:'der'}).toString('base64url'),
    publicKey:publicKey.export({format:'jwk'}).x};
}

function keyFor(privateKey, peer, context) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(peer)) throw Error('Invalid recipient key.');
  const shared = diffieHellman({privateKey,publicKey:createPublicKey({
    key:{kty:'OKP',crv:'X25519',x:peer},format:'jwk'})});
  return hkdfSync('sha256',shared,Buffer.alloc(0),context,32);
}
function associated({proposal,friend,recipientAgent}) {
  return Buffer.from(JSON.stringify(['pocketvegas.meeting.v1',proposal,friend,recipientAgent]));
}
function encrypt(value, peer, aad) {
  const {privateKey,publicKey} = generateKeyPairSync('x25519');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(privateKey, peer, aad), iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return Buffer.concat([Buffer.from(publicKey.export({format:'jwk'}).x,'base64url'),
    iv,cipher.getAuthTag(),body]).toString('base64url');
}
function decrypt(envelope, secret, aad, max) {
  const box = Buffer.from(envelope,'base64url');
  if (box.length < 61 || box.length > max) throw Error('Invalid meeting proposal.');
  const privateKey = createPrivateKey({key:Buffer.from(secret,'base64url'),type:'pkcs8',format:'der'});
  const decipher = createDecipheriv('aes-256-gcm',keyFor(privateKey,box.subarray(0,32).toString('base64url'),aad),box.subarray(32,44));
  decipher.setAAD(aad);decipher.setAuthTag(box.subarray(44,60));
  return JSON.parse(Buffer.concat([decipher.update(box.subarray(60)),decipher.final()]).toString('utf8'));
}

export function sealSlot(value, peer, binding) {
  return encrypt(value, peer, associated(binding));
}

function validSlot(slot) {
  return slot && Object.keys(slot).sort().join() === 'durationMinutes,start' &&
    typeof slot.start === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(slot.start) &&
    new Date(slot.start).toISOString() === slot.start && Number.isInteger(slot.durationMinutes) &&
    slot.durationMinutes >= 1 && slot.durationMinutes <= 1440;
}

export function openSlot(envelope, secret, binding) {
  const value = decrypt(envelope, secret, associated(binding), 512);
  if (validSlot(value)) return value;
  if (value && Object.keys(value).join() === 'slots' && Array.isArray(value.slots) &&
      value.slots.length >= 1 && value.slots.length <= 6 && value.slots.every(validSlot) &&
      new Set(value.slots.map(slot => slot.start)).size === value.slots.length) return value;
  throw Error('Invalid meeting proposal.');
}

// This capability only accepts the receiving delegate's authored opening line.
const openingAAD = id => Buffer.from(JSON.stringify(['pocketvegas.room-opening.v1', id, 'receiver']));
export function sealOpening(text, peer, id) { return encrypt(text, peer, openingAAD(id)); }
export function openOpening(box, secret, id) {
  const text = decrypt(box, secret, openingAAD(id), 3200);
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>512) throw Error('Invalid room opening');
  return text;
}

const profileAAD=(id,side)=>Buffer.from(JSON.stringify(['pv.delegate-profile.v1',id,side]));
export const sealProfile=(profile,key,id,side)=>encrypt(profile,key,profileAAD(id,side));
export const openProfile=(box,key,id,side)=>decrypt(box,key,profileAAD(id,side),5200);
