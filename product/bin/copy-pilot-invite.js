// Operator command. The runtime API role cannot issue invitations.
import {execFileSync} from 'node:child_process';
import {database} from '../src/db.js';
import {issueInvitation} from '../src/admission.js';
import {uuid} from '../src/input.js';

const [action='issue',id]=process.argv.slice(2);
if(!['issue','revoke'].includes(action) || (action==='issue'&&id))throw Error('Use issue or revoke <invitation-id>');
if(process.env.PV_API_DATABASE_URL&&!process.env.PV_ADMIN_DATABASE_URL)throw Error('Supply the matching PV_ADMIN_DATABASE_URL in your operator environment');
const admin=database('admin');
try{
  if(action==='issue'){
    const invite=await issueInvitation(admin);
    if(process.platform==='darwin'){
      execFileSync('pbcopy',[],{input:invite.code});
      console.log('Invitation copied. ID '+invite.id+' expires '+invite.expiresAt.toISOString());
    }else{
      process.stderr.write('Invitation ID '+invite.id+' expires '+invite.expiresAt.toISOString()+'\n');
      process.stdout.write(invite.code+'\n');
    }
  }else{
    const result=await admin.query('UPDATE pv.signup_invitations SET revoked_at=now() WHERE id=$1 AND used_at IS NULL AND revoked_at IS NULL',[uuid(id)]);
    console.log(result.rowCount?'Invitation revoked.':'No active invitation matched.');
  }
}finally{await admin.end();}
