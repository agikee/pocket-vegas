import { execFileSync } from 'node:child_process';

const code = process.env.PV_ONBOARDING_INVITE;
if (!code || code.length < 32) throw Error('The pilot invitation has not been configured');
execFileSync('pbcopy', [], { input: code, stdio: ['pipe','ignore','inherit'] });
console.log('Pilot invitation copied to the clipboard.');
