export const h=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
export const link=(label,path,css='text-button')=>'<a class="'+css+'" href="#'+h(path)+'">'+h(label)+icon('arrow')+'</a>';
export const submit=(label,css='primary')=>'<button type="submit" class="'+css+'">'+h(label)+'</button>';
export function heading(title,sub='',action=''){return '<div class="welcome page-heading"><div><h1 tabindex="-1">'+h(title)+'</h1>'+(sub?'<p class="summary">'+h(sub)+'</p>':'')+'</div>'+action+'</div>';}
export function empty(title,copy,action=''){return '<div class="empty-state"><h3>'+h(title)+'</h3><p class="note">'+h(copy)+'</p>'+action+'</div>';}
export const check=(name,label,checked=false,detail='')=>'<label class="checkline"><input type="checkbox" name="'+h(name)+'" '+(checked?'checked':'')+'><span>'+h(label)+(detail?'<small>'+h(detail)+'</small>':'')+'</span></label>';
export const field=(label,name,type='text',attr='')=>'<label class="field">'+h(label)+'<input type="'+type+'" name="'+name+'" '+attr+'></label>';
export const initials=name=>name.trim().split(/\s+/).map(s=>Array.from(s)[0]).slice(0,2).join('').toUpperCase();
export function friendLabel(friend,people){
  const duplicate=people.some(other=>other.id!==friend.id&&other.peer.name.toLowerCase()===friend.peer.name.toLowerCase());
  return duplicate&&friend.peer.handle?friend.peer.name+' (@'+friend.peer.handle+')':friend.peer.name;
}
export const avatar=(name,i=0)=>'<span class="avatar av'+(i%3)+'" aria-hidden="true">'+h(initials(name))+'</span>';
export const bot='<span class="bot-tile" aria-hidden="true"><svg class="bot" viewBox="0 0 32 32"><path d="M8 4h4v4h8V4h4v4h-2v3h4v3h3v9h-3v3h-5v3h-3v-3h-5v3h-3v-3H6v-3H3v-9h3v-3h4V8H8z"/><path fill="#eee68f" d="M9 15h4v4H9zm11 0h4v4h-4z"/></svg></span>';
export function consent(notice,active) {
  const processor=h(notice.processor||'external model');
  const option=(v,title)=>'<label class="option"><input required type="radio" name="consent" value="'+v+'" '+(active===v?'checked':'')+'><span>'+title+'</span></label>';
  const pilotNote=notice.mode==='onboarding'?'<p class="note">This preference applies to future private conversations. Private requests are unavailable on this installation.</p>':'';
  return '<fieldset class="block processing-choice"><legend>Allow '+processor+' processing?</legend>'+pilotNote+'<p class="note">'+h(notice.text)+'</p>'+'<div class="choices">'+option('off','Keep <span class="sr-only">external processing </span>off')+option('on','Allow '+processor+'<span class="sr-only"> processing</span>')+'</div></fieldset>';
}
export async function api(path,method='GET',body) {
  const r=await fetch('/api/v1'+path,{method,headers:body?{'Content-Type':'application/json'}:{},credentials:'same-origin',redirect:'error',cache:'no-store',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
  const data=await r.json();if(!r.ok)throw Object.assign(new Error(data.error),{status:r.status});return data;
}
export function message(e){
  const emailErrors={email_unavailable:'Email signup is temporarily unavailable.',email_delivery_failed:'We couldn’t send the verification email. Try again in a few minutes.',
    email_capacity:'Email signup has reached its daily sending limit. Try again tomorrow.',email_verification_required:'Verify your email before creating an account.'};
  if(e.message==='friend_daily_limit')return 'You’ve reached your daily limit for sending friend requests. Try again after midnight UTC.';
  if(e.message==='conversation_daily_limit')return 'You’ve reached your daily limit for starting private conversations. Try again after midnight UTC.';
  if(emailErrors[e.message])return emailErrors[e.message];
  const identityErrors={invalid_handle:'Use 3–40 letters, numbers or underscores. Start with a letter. The pv_ prefix is reserved.',handle_taken:'That handle is unavailable. Try another.',stale_handle:'Your handle changed in another session. Review your current handle above, then save again.',incoming_agent_unavailable:'Choose an agent running on your own machine with permission to answer requests and read receipts.'};
  if(identityErrors[e.message])return identityErrors[e.message];
  const messages={profile_fields_limit:'Choose up to 12 delegate profile fields.',friend_request_limit:'This friendship has reached its daily request limit.',review_current_terms:'The terms or privacy notice changed. Please confirm your agreement again.',agreement_required:'Agree to the Terms of Service and Privacy Notice to create your account.',invalid_invitation:'This invitation code can’t be used. Check the code or ask for a new invitation.',signup_unavailable:'Invitations are temporarily unavailable.',choose_limits:'Choose an accepted friend and at least one field to delegate.',invalid_credentials:'The email or password did not match.',registration_unavailable:'This login is unavailable. Try signing in.',password_too_short:'Choose a password with at least 12 characters.',stale_revision:'These settings changed. Review the latest values before saving.',scope_required:'This agent needs permission for that action.',delegation_limit:'This action is outside the agent’s delegation.',unknown_command:'Choose a supported agent action.',choose_exact_friend:'Use the full name of one accepted friend.',invalid_input:'Check the fields and try again.',not_found:'That item is unavailable to this account.',notice_changed:'The processing notice changed. Read the current version.',consent_required:'The request cannot proceed with the current permissions.',connect_agent:'Link an agent with the required permissions first.',intake_closed:'The approval window has closed.',request_closed:'This request is closed.',invitation_disabled:'Request invitations are unavailable for this friend.',try_again_later:'Too many attempts. Try again later.'};
  return messages[e.message]||'The service could not complete this request. Try again.';
}
let timer;
export function announce(text){const n=document.querySelector('#notice');n.textContent=text;clearTimeout(timer);timer=setTimeout(()=>n.textContent='',6500);}
export function modal(title,html){const d=document.querySelector('#overlay');if(d.open)d.close();document.querySelector('#dialog-title').textContent=title;document.querySelector('#dialog-body').innerHTML='<div class="dialog-content">'+html+'</div>';d.showModal();}
export function time(value){return new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(value));}
export function receiptLine(r){
  if(r.outcome==='agreed')return 'Option '+r.option+' agreed';
  return r.outcome==='unavailable'?'Unavailable':'No agreement';
}
