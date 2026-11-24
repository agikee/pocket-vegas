import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {link,mkdir,open,readFile,rename,stat,unlink} from 'node:fs/promises';

export async function getPrivate(file) {
  try {
    if ((await stat(file)).mode & 0o077) throw Error('Owner-host records must be private (chmod 600).');
    return JSON.parse(await readFile(file,'utf8'));
  } catch (e) {if (e.code === 'ENOENT') return null;throw e;}
}

// Publish complete private files. Parallel workers see the same winner; a
// crash cannot replace a valid private key or invitation with a partial file.
export async function save(dir,name,value,replace=false) {
  await mkdir(dir,{recursive:true,mode:0o700});
  const target=join(dir,name), tmp=join(dir,randomUUID()+'.tmp');
  const handle=await open(tmp,'wx',0o600);
  try {
    await handle.writeFile(JSON.stringify(value)+'\n');
    await handle.sync();await handle.close();
    if (replace) await rename(tmp,target);
    else {
      try {await link(tmp,target);} catch (e) {if (e.code!=='EEXIST') throw e;}
    }
    const directory=await open(dir,'r');
    try {await directory.sync();} finally {await directory.close();}
    return await getPrivate(target);
  } finally {
    await handle.close();
    await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }
}
