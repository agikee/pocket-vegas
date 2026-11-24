export class Problem extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
export function ensure(value, status = 400, code = 'invalid_input') {
  if (!value) throw new Problem(status, code);
}
export function fields(body, required, optional = []) {
  ensure(body && typeof body === 'object' && !Array.isArray(body));
  ensure(required.every(k => Object.hasOwn(body,k)));
  ensure(Object.keys(body).every(k => required.includes(k) || optional.includes(k)));
  return body;
}
export function string(value,min,max) {
  ensure(typeof value === 'string' && value.trim().length >= min && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value));
  return value.trim();
}
export function uuid(value) {
  ensure(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value));
  return value.toLowerCase();
}
export function choice(value, allowed) { ensure(allowed.includes(value)); return value; }
export function strings(value, allowed) {
  ensure(Array.isArray(value) && value.length <= allowed.length && value.every(x => allowed.includes(x)) && new Set(value).size === value.length);
  return [...value].sort();
}
export function bool(value) { ensure(typeof value === 'boolean'); return value; }
export function version(value) { ensure(Number.isSafeInteger(value) && value > 0); return value; }
export function current(revision, supplied) { ensure(revision === version(supplied),409,'stale_revision'); }
export async function readBody(req) {
  ensure(req.headers['content-type']?.split(';')[0] === 'application/json',415,'json_required');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes += chunk.length; ensure(bytes <= 16384,413,'body_too_large'); chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Problem(400,'invalid_json'); }
}

export function handle(value,{claim=false}={}) {
  const raw=string(value,3,41).replace(/^@/,'');
  ensure(/^[A-Za-z][A-Za-z0-9_]{2,39}$/.test(raw),400,'invalid_handle');
  const canonical=raw.toLowerCase();
  ensure(!claim || !canonical.startsWith('pv_'),400,'invalid_handle');
  return canonical;
}
