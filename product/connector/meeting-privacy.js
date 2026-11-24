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
export function sealSlot(slot, peer, binding) {
  const {privateKey,publicKey} = generateKeyPairSync('x25519');
  const aad = associated(binding), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(privateKey, peer, aad), iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(JSON.stringify(slot),'utf8'),cipher.final()]);
  return Buffer.concat([Buffer.from(publicKey.export({format:'jwk'}).x,'base64url'),
    iv,cipher.getAuthTag(),body]).toString('base64url');
}
export function openSlot(envelope, secret, binding) {
  const box = Buffer.from(envelope,'base64url');
  if (box.length < 61 || box.length > 512) throw Error('Invalid meeting proposal.');
  const privateKey = createPrivateKey({key:Buffer.from(secret,'base64url'),type:'pkcs8',format:'der'});
  const aad = associated(binding);
  const decipher = createDecipheriv('aes-256-gcm',keyFor(privateKey,box.subarray(0,32).toString('base64url'),aad),box.subarray(32,44));
  decipher.setAAD(aad);decipher.setAuthTag(box.subarray(44,60));
  const slot = JSON.parse(Buffer.concat([decipher.update(box.subarray(60)),decipher.final()]).toString('utf8'));
  if (Object.keys(slot).sort().join() !== 'durationMinutes,start' || typeof slot.start !== 'string'
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(slot.start)
      || new Date(slot.start).toISOString() !== slot.start || !Number.isInteger(slot.durationMinutes)
      || slot.durationMinutes < 1 || slot.durationMinutes > 1440) throw Error('Invalid meeting proposal.');
  return slot;
}
