import {once} from 'node:events';
import {fstatSync} from 'node:fs';
import {isIP} from 'node:net';
import {ensure} from './input.js';

// Only the separate HTTP server attached to the named systemd socket uses this resolver.
export function tunnelClientAddress(req) {
  const value=req.headers['cf-connecting-ip'];
  ensure(req.socket.remoteAddress===undefined && typeof value==='string' && !value.includes('%'),
    503,'visitor_address_unavailable');
  const family=isIP(value);
  ensure(family!==0,503,'visitor_address_unavailable');
  if(family===4)return value;
  const canonical=new URL('http://['+value+']/').hostname.slice(1,-1);
  const mapped=/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if(!mapped)return canonical;
  return mapped.slice(1).flatMap(word=>{
    const n=parseInt(word,16);
    return [n>>>8,n&255];
  }).join('.');
}

export function hasTunnelSocket() {
  const {LISTEN_PID,LISTEN_FDS,LISTEN_FDNAMES}=process.env;
  if(!LISTEN_PID && !LISTEN_FDS && !LISTEN_FDNAMES)return false;
  if(LISTEN_PID!==String(process.pid) || LISTEN_FDS!=='1' || LISTEN_FDNAMES!=='pocketvegas-cloudflared'){
    throw new Error('Expected one systemd socket named pocketvegas-cloudflared for this API process');
  }
  return true;
}

export async function listenTunnel(server) {
  // systemd owns the filesystem entry and keeps listening across API restarts.
  if(!fstatSync(3).isSocket())throw new Error('The tunnel descriptor must be a Unix socket');
  server.listen({fd:3});
  await once(server,'listening');
  const address=server.address();
  if(address && typeof address!=='string'){
    server.close();
    throw new Error('The tunnel descriptor must be a Unix socket');
  }
}
