import './sandbox-example.js';
import {captureAccountLink,clearAccountLink,accountActionPage,submitAccountAction} from './account-actions.js';
import {receiptLine,api,h,icon,link,field,submit,announce,modal,initials,message,empty} from './ui.js';
import {signup,emailStep,policyPage,policyAvailable,desk,friendsPage,friendDetail,agentsPage,settings,permissions,personMatch,profileKeyPattern,profileField,profileSummary} from './views.js';
import {cloudUnavailable,connectionPanel,dotsPreview,hostName,hostNote,hostSubmitLabel,pairingBody,stateLabel,supportsAction} from './onboarding.js';
import {requestsPage,commandFields,syncFriends,meetingStatus} from './requests.js';
import {agentHostCapabilities} from './readiness.js';
import {receiptAdvice} from './decision-help.js';

const $=id=>document.getElementById(id);
let state={},generation=0,activeCommand=null,polling=false;
let openDotsAfterLogin=false;
let signupDraft=null;
let verificationToken=null,emailRequest=null,resendTimer;
function policyVersions(notice){
 return JSON.stringify([notice.termsVersion,notice.privacyVersion,notice.version]);
}
function saveSignupDraft(form,returnFocus='signup-agreement'){
 const values={};
 for(const key of ['name','email','handle','password','inviteCode']){
   if(form.elements[key])values[key]=form.elements[key].value;
 }
 const agreedVersions=form.elements.agreementAccepted?.checked?policyVersions(state.notice):null;
 signupDraft={values,returnFocus,agreedVersions,google:form.dataset.googleDraft||null,email:form.dataset.emailDraft||null};
}
function forgetSignup(){
 signupDraft=null;
 const form=document.querySelector('[data-op="signup"]');
 if(form)form.reset();
}
window.addEventListener('pagehide',()=>{forgetSignup();clearAccountLink();verificationToken=null;emailRequest=null;});
window.addEventListener('pageshow',event=>{if(event.persisted)void render();});
const pilot=()=>state.notice?.mode==='onboarding';
let updatesStarted=false;
const route=()=>location.hash.slice(1).split('/');
const go=path=>{if(location.hash==='#'+path)void render();else location.hash=path;};
function setIdentity(me){
 const brand=document.querySelector('.wordmark');
 brand.href=me?'#desk':'#home';brand.setAttribute('aria-label',me?'PocketVegas desk':'PocketVegas home');
 const entry=$('entry-link');entry.hidden=!!me;
 const login=route()[0]==='login';entry.href=login?'#signup':'#login';entry.textContent=login?'Create account':'Sign in';
 document.querySelector('.nav').hidden=!me;$('profile').hidden=!me;$('account-link').hidden=!me;
 if(me){$('profile').innerHTML='<span class="owner-avatar">'+h(initials(me.name))+'</span><span>'+h(me.name)+'</span>'+icon('down');$('profile').setAttribute('aria-label',me.name+'’s account settings');}
}
async function loadDecisions(previous={}){
 const tags=previous.tags||{requests:[],receipts:[]};
 const [diff,meetings]=await Promise.all([api('/decision-changes','POST',tags),api('/meetings')]);
 const unchanged=meetings.length===previous.meetings?.length&&meetings.every((m,i)=>{
   const old=previous.meetings[i];
   return m.id===old.id&&m.status===old.status&&m.friend===old.friend&&m.direction===old.direction;
 });
 const next={tags:{},meetings:unchanged?previous.meetings:meetings};
 for(const name of ['requests','receipts']){
   const patch=diff[name];
   if(!patch){
     next.tags[name]=tags[name];
     next[name]=previous[name]||[];
     continue;
   }
   next.tags[name]=patch.order.map(i=>i>=0?tags[name][i]:patch.changed[-1-i].tag);
   next[name]=patch.order.map(i=>i>=0?previous[name][i]:patch.changed[-1-i].row);
 }
 return next;
}
async function render(focus=false){
 const stamp=++generation,main=$('main');main.setAttribute('aria-busy','true');
 if(location.hash==='#signup/terms')history.replaceState(null,'','#terms');
 captureAccountLink();
 const [destination,section,fragmentToken]=route();
 verificationToken=destination==='signup'&&section==='verify'&&/^[\w-]{43}$/.test(fragmentToken||'')?fragmentToken:null;
 if(destination!=='signup'||section!=='check')emailRequest=null;
 clearTimeout(resendTimer);
 if(destination!=='signup'&&destination!=='terms')forgetSignup();
 const details=main.querySelector('[data-op="signup"]');
 if(destination==='terms'&&details){
   const returnFocus=section==='service'?'signup-terms-link':section==='privacy'?'signup-privacy-link':'policy-link';
   saveSignupDraft(details,returnFocus);
 }
 if($('overlay').open)$('overlay').close();
 try{
  const [notice,me]=await Promise.all([api('/notice'),api('/me').catch(e=>{if(e.status===401)return null;throw e;})]);
  if(stamp!==generation)return;
  let [view,id,host]=route();view=view||(me?'desk':'home');
  if(me&&view==='home'){history.replaceState(null,'','#desk');view='desk';id=undefined;}
  const onboarding=notice.mode==='onboarding';
  if(onboarding && view==='requests'){history.replaceState(null,'','#desk'); view='desk'; id=undefined;}
  let next={me,notice};
  if(me)forgetSignup();
  const openingSignupLink=view==='signup'&&section==='verify'&&!!verificationToken;
  const accountAction=view==='password'||(view==='account'&&['delete','deletion-email','deleted','expired'].includes(section));
  if(me&&view!=='terms'&&!openingSignupLink&&!accountAction){
   const needsDecisions=!onboarding&&['desk','requests','signup','login'].includes(view);
   const [agents,friends,decisions]=await Promise.all([api('/agents'),api('/friends'),needsDecisions?loadDecisions():{meetings:[],requests:[],receipts:[]}]);
   next={...next,agents,friends,...decisions};
   if(!onboarding && view==='friend' && friends.some(f=>f.id===id && f.state==='accepted')){
     next.profile=await api('/friends/'+id+'/profile').catch(error=>{if(error.status===401)throw error;return null;});
   }
  }
  if(stamp!==generation)return;
  state=next;setIdentity(me);
  document.querySelector('.nav a[href="#requests"]').hidden=onboarding;
  if(me && !onboarding && !updatesStarted){startUpdates();updatesStarted=true;}
  const home=!me&&view==='home';
  main.classList.toggle('landing',home);
  $('footer-label').textContent=home?'PocketVegas':'Private owner console';
  let restoredFocus,agreementChanged=false;
  if(home){
   main.replaceChildren($('landing-template').content.cloneNode(true));
   if(onboarding){
     main.querySelector('[data-landing-signup]').textContent='Use an invitation';
     $('landing-setup').textContent='With an invitation, you can link an agent and manage friend permissions here. Private requests are unavailable on this installation.';
     $('landing-chat-hosts').textContent='You can link Codex or Claude Code here to check your connection and manage the permissions you choose.';
   }
   restoredFocus=landingSectionTarget(section);
  }else if(accountAction){
   if(!me&&view==='account'&&section==='delete')$('entry-link').hidden=true;
   main.innerHTML=accountActionPage(view,section,next);
  }else if(me&&openingSignupLink){
   main.innerHTML=emailStep('switch',me.email);
  }else if(view==='terms'){
   main.innerHTML=policyPage(notice,{returnTo:signupDraft?.google?'signup/google':signupDraft?.email?'signup/email':signupDraft?'signup':'',signedIn:!!me});
   if(section==='service')restoredFocus=$('policy-terms');
   if(section==='privacy')restoredFocus=$('policy-privacy');
  }else if(!me){
   if(view==='agents'&&id==='link'&&host==='dots')openDotsAfterLogin=true;
   view=view==='login'?'login':'signup';
   if(view==='signup'&&destination!=='signup')history.replaceState(null,'','#signup');
   const feedback={'invitation-needed':'This invitation code can’t be used. Request a new invitation to continue.','google-expired':'Your Google sign-in expired. Start again to continue.','google-cancelled':'Google sign-in was cancelled.','google-failed':'Google sign-in could not be verified. Please try again.','google-conflict':'This email already uses another sign-in. Use the original method to access your account.'};
   let status=feedback[section]||'';
   if(view==='signup'&&section==='email'){
     try{next.verifiedEmail=await api('/auth/email/pending');}
     catch(error){
       if(![404,410].includes(error.status))throw error;
       if(stamp===generation)go('signup/expired');return;
     }
     if(stamp!==generation)return;
   }else if(view==='signup'&&section==='google'){
     try{next.google=await api('/auth/google/pending');}
     catch(error){
       if(stamp!==generation)return;
       if(![404,409,410].includes(error.status))throw error;
       view='login';status=feedback[error.status===409?'google-conflict':'google-expired'];
       history.replaceState(null,'','#login');
       setIdentity(null);
     }
     if(stamp!==generation)return;
   }
   if(view==='signup'&&section==='check'){
     main.innerHTML=emailRequest?emailStep('check',emailRequest.body.email):emailStep('waiting');
     if(emailRequest)updateResend();
   }else if(view==='signup'&&['expired','verify'].includes(section)){
     main.innerHTML=emailStep(section==='verify'&&verificationToken?'verify':'expired');
   }else main.innerHTML=signup(notice,view==='login',next.google,status,next.verifiedEmail);
   if(signupDraft&&(signupDraft.google!==(next.google?.draftId||null)||signupDraft.email!==(next.verifiedEmail?.draftId||null)))signupDraft=null;
   if(view==='signup'&&signupDraft&&!next.google?.link){
     const form=main.querySelector('[data-op="signup"]');
     for(const [name,value] of Object.entries(signupDraft.values)){
       if(form.elements[name])form.elements[name].value=value;
     }
     if(signupDraft.agreedVersions){
       agreementChanged=signupDraft.agreedVersions!==policyVersions(notice);
       if(form.elements.agreementAccepted)form.elements.agreementAccepted.checked=!agreementChanged;
     }
     restoredFocus=$(signupDraft.returnFocus)||form.querySelector('[data-retry]');
     signupDraft=null;
   }
  }
  else {
   if(view==='signup'||view==='login')view='desk';
   if(view==='desk')main.innerHTML=desk(state);
   else if(view==='friends')main.innerHTML=friendsPage(state);
   else if(view==='friend')main.innerHTML=friendDetail(state,id);
   else if(view==='agents'||view==='agent'){
     const linking=view==='agents'&&id==='link';
     main.innerHTML=agentsPage(state,view==='agent'?id:null,linking,host==='dots'?'dots':'codex');
     if(linking)updateHostForm(main.querySelector('[data-op="agent"]'));
   }
   else if(view==='settings'){
    main.innerHTML=settings(state);
    if(id==='account'){const detail=$('account-removal');detail.open=true;restoredFocus=detail.querySelector('summary');}
   }
   else if(view==='requests')main.innerHTML=requestsPage(state,id==='agent');
   else main.innerHTML=empty('Page unavailable','Return to your desk.',link('Open desk','desk'));
  }
  if(stamp!==generation)return;
  for(const a of document.querySelectorAll('.nav a')){const active=a.hash.slice(1)===(view==='friend'?'friends':view==='agent'?'agents':view);if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');}
  if(view==='requests'&&id==='agent'){
    const form=main.querySelector('[data-op=command]');if(form)syncFriends(form,state);void refreshAgentReceipt();
  }
  document.title=main.querySelector('h1')?.textContent+' · PocketVegas';
  if(focus){main.querySelector('h1')?.focus({preventScroll:true});scrollTo(0,0);}
  if(agreementChanged&&$('signup-agreement'))report(new Error('review_current_terms'),$('signup-agreement').form);
  else if(restoredFocus){
   restoredFocus.focus();
   if(view==='terms'||home)restoredFocus.scrollIntoView({block:'start'});
  }
 }catch(e){if(stamp===generation){state={};setIdentity(null);main.classList.remove('landing');$('footer-label').textContent='Private owner console';main.innerHTML=empty('Console unavailable',message(e),'<button class="secondary" data-retry>Try again</button>');}}
 finally{if(stamp===generation)main.removeAttribute('aria-busy');}
}
function report(e,form){
 if(e.message==='stale_revision' && ['friend-profile','grant'].includes(form?.dataset.op) && form.isConnected){
   let feedback=form.querySelector('[role="alert"]');
   if(!feedback){
     feedback=document.createElement('p');feedback.className='error-line';feedback.setAttribute('role','alert');
     form.append(feedback);
   }
   feedback.textContent='These settings changed in another session. Reload the saved settings and review them before saving.';
   if(!form.querySelector('[data-retry]')){
     const reload=document.createElement('button');reload.type='button';reload.className='secondary';
     reload.dataset.retry='';reload.textContent='Reload saved settings';form.append(reload);
   }
   form.querySelector('[data-retry]').focus();return;
 }
 if(e.message==='invalid_invitation'&&form?.dataset.emailDraft){forgetSignup();go('signup/invitation-needed');return;}
 const accountOp=/^(password|deletion)-/.test(form?.dataset.op||'');
 if(accountOp&&!form.isConnected)return;
 if(accountOp&&e.message==='email_link_expired'){
   clearAccountLink();go(form.dataset.op==='password-reset'?'password/expired':'account/expired');return;
 }
 if(e.message==='email_link_expired'){
   forgetSignup();verificationToken=null;history.replaceState(null,'','#signup/expired');void render(true);return;
 }
 if(e.message==='email_account_changed'){
   forgetSignup();void render();announce('The verified email changed. Review the address before continuing.');return;
 }
 if(e.message==='google_account_changed'){
   forgetSignup();void render();announce('The selected Google account changed. Review the account and try again.');return;
 }
 if(e.message==='google_expired'){go('login/google-expired');return;}
 if(e.message==='google_link_conflict'){go('login/google-conflict');return;}
 const accountErrors={unauthenticated:'Sign in to the account that received the deletion email.',email_unavailable:'Account email is temporarily unavailable. Try again later.',email_capacity:'The daily email limit has been reached. Try again tomorrow.',email_delivery_failed:'Email delivery is temporarily unavailable. Try again later.',deletion_account_mismatch:'This link belongs to a different account. Switch to the account that received the email.'};
 const text=accountOp&&accountErrors[e.message]?accountErrors[e.message]:form?.dataset.op==='google-link'&&e.message==='invalid_credentials'?'That PocketVegas password did not match.':message(e);
 announce(text);
 if(['login','google-link'].includes(form?.dataset.op)&&e.message==='invalid_credentials'){
   form.elements.password.value='';form.elements.password.focus();
 }else if(e.status===401||e.message==='stale_revision'||e.message==='notice_changed'){void render();return;}
 if(form?.isConnected){
   let n=form.querySelector('[role="alert"]');
   if(!n){n=document.createElement('p');n.className='error-line';n.setAttribute('role','alert');form.append(n);}
   n.textContent=text;
   if(['invalid_invitation','invalid_handle','handle_taken','stale_handle','agreement_required','review_current_terms','registration_unavailable','password_too_short'].includes(e.message)){
     const names={invalid_invitation:'inviteCode',agreement_required:'agreementAccepted',review_current_terms:'agreementAccepted',registration_unavailable:'email',password_too_short:'password'};
     const input=form.elements[names[e.message]||'handle']||form.elements.query;
     if(input){
       const disclosure=input.closest('details');if(disclosure)disclosure.open=true;
       n.id=input.name+'-error';
       if(input.dataset.description===undefined)input.dataset.description=input.getAttribute('aria-describedby')||'';
       input.setAttribute('aria-invalid','true');
       input.setAttribute('aria-describedby',[input.dataset.description,n.id].filter(Boolean).join(' '));
       input.focus();
     }
   }
 }
}
function updateHostForm(form){
 const host=form.elements.host.value;
 form.querySelector('.host-note').textContent=hostNote(host);
 form.querySelector('[data-host-guide]').innerHTML=host==='dots'&&cloudUnavailable(host)?dotsPreview(pilot()):'';
 for(const key of Object.keys(permissions)){
   const input=form.elements[key];
   if(!input)continue;
   input.disabled=!supportsAction(host,key);
   input.closest('label').hidden=input.disabled;
 }
 const profile=form.elements['field-profile'];
 if(profile){
   profile.disabled=!agentHostCapabilities(host).nativeChat;
   profile.closest('label').hidden=profile.disabled;
   if(profile.disabled)profile.checked=false;
 }
 const button=form.querySelector('button[type=submit]');
 button.textContent=hostSubmitLabel(host);
 button.disabled=cloudUnavailable(host);
}
function confirmation(title,text,label,action){
 modal(title,'<p>'+h(text)+'</p><div class="form-foot"><button class="secondary" id="cancel-action">Cancel</button><button class="primary" id="confirm-action">'+h(label)+'</button></div>');
 $('cancel-action').onclick=()=>$('overlay').close();$('confirm-action').onclick=async e=>{e.target.disabled=true;try{await action();$('overlay').close();await render();}catch(err){$('overlay').close();report(err);}};
}

function showPairing(result,secret){
 const originRoute=location.hash;
 const dialog=$('overlay');
 modal('Connect '+result.name,pairingBody(result,secret,pilot()));
 dialog.addEventListener('close',()=>{
   if(dialog.open||location.hash!==originRoute||!['BODY','DIALOG','HTML'].includes(document.activeElement?.tagName))return;
   const control=document.querySelector('#main [data-renew],#main [data-open-muse],#main a[href="#agent/'+CSS.escape(result.id)+'"]');
   control?.focus({preventScroll:true});
 },{once:true});
 const done=$('pair-done');
 if(done)done.onclick=async()=>{
   done.disabled=true;
   try{
     const agent=(await api('/agents')).find(a=>a.id===result.id);
     if(!agent){$('overlay').close();go('agents');return;}
     if(agent.state==='expired'||agent.state==='linked'){
       $('overlay').close();go('agent/'+agent.id);announce(stateLabel(agent)+'.');return;
     }
     announce('Waiting for setup. Complete the connection in your agent app.');
     let status=$('pair-status');
     if(!status){
       status=document.createElement('p');status.id='pair-status';status.className='note';status.setAttribute('role','status');
       done.closest('.form-foot').before(status);
     }
     status.textContent='Still waiting for your agent to pair.';
   }catch(e){report(e);}
   finally{if(done.isConnected)done.disabled=false;}
 };
}

async function command(body){
 activeCommand=body.key;
 const job=await api('/commands','POST',body);
 const output=$('chat-result');
 if(output){output.dataset.command='true';output.textContent='Waiting for your linked agent…';}
 for(let i=0;i<30;i++){
  if(activeCommand!==job.id||!output?.isConnected)return;
  const c=await api('/commands/'+job.id);
  if(c.outcome==='pending'){await new Promise(r=>setTimeout(r,500));continue;}
  if(c.outcome!=='done'){output.textContent=({denied:'The agent lacks permission for this action.',conflict:'The settings changed. Review the current permissions.',expired:'This command expired.',unavailable:'The agent could not complete this action.'})[c.outcome];return;}
  if(c.operation==='grant'){
    state.friends=await api('/friends');
    const friend=state.friends.find(f=>f.id===c.friend);
    output.textContent=(friend?.peer.name||'Your friend')+(c.enabled?' can now send you requests.':' can no longer send you requests.');
  }
  if(c.operation==='inspect'){const f=await api('/friends/'+c.friend+'/access');output.textContent=f.peer.name+(f.outgoing.invite?' can send you requests.':' cannot send you requests.');}
  if(c.operation==='friends'){output.textContent=(await api('/friends')).filter(f=>f.state==='accepted').map(f=>f.peer.name).join(', ')||'No friends yet.';}
  if(c.operation==='receipt'){
    const r=(await api('/receipts')).find(r=>r.id===c.reference);
    output.textContent=r?(await ownerReceipt(r)).text:'No released receipt.';
  }
  return;
 }
 if(output?.isConnected)output.textContent='Your agent has not picked this up yet. Check that its connector is running.';
}

function selectedProfileFields(form){
 return Array.from(form.querySelectorAll('input[name="profileField"]:checked'),input=>input.value);
}
function updateProfilePreview(form){
 form.querySelector('[data-profile-summary]').textContent=profileSummary(selectedProfileFields(form));
}
function addProfileField(form){
 const input=form.elements.newField,key=input.value.trim();
 if(['constructor','prototype'].includes(key)){
   input.setCustomValidity('This field name is reserved. Choose another name.');input.reportValidity();return false;
 }
 if(!profileKeyPattern.test(key)){
   input.setCustomValidity('Start with a lowercase letter and use lowercase letters, numbers or underscores.');
   input.reportValidity();return false;
 }
 const list=form.querySelector('[data-profile-fields]');
 let checkbox=Array.from(list.querySelectorAll('input')).find(field=>field.value===key);
 if(!checkbox?.checked && selectedProfileFields(form).length>=12){
   input.setCustomValidity('Choose up to 12 fields. Clear a field before adding another.');
   input.reportValidity();return false;
 }
 if(!checkbox)list.insertAdjacentHTML('beforeend',profileField(key,true));
 else checkbox.checked=true;
 input.value='';input.setCustomValidity('');
 updateProfilePreview(form);
 form.dataset.edited='true';input.focus();return true;
}
const shareCode=value=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.trim());
document.addEventListener('input',event=>{
 const input=event.target,form=input.form;
 if(!form)return;
 form.dataset.edited='true';
 if(form.dataset.op==='friend-profile'){
   form.elements.newField.setCustomValidity('');
   if(input.name==='profileField'){
     if(selectedProfileFields(form).length>12){
       input.checked=false;announce('Choose up to 12 fields.');
     }
     updateProfilePreview(form);
   }
 }
 if(input.getAttribute('aria-invalid')==='true'){
   announce('');
   input.removeAttribute('aria-invalid');
   if(input.dataset.description)input.setAttribute('aria-describedby',input.dataset.description);
   else input.removeAttribute('aria-describedby');
   document.getElementById(input.name+'-error')?.remove();
 }
 if(form.dataset.op==='find-friend'){
   $('person-match').replaceChildren();
   form.querySelector('[role=alert]')?.remove();
   form.querySelector('[type=submit]').textContent=shareCode(input.value)?'Send request':'Find person';
 }
});
document.addEventListener('change',event=>{
 const input=event.target;
 if(input.name==='handle'&&['signup','change-handle'].includes(input.form?.dataset.op))input.value=input.value.trim().replace(/^@/,'');
 if(input.form?.dataset.op==='command'&&['agent','action'].includes(input.name)){
   if(input.name==='agent')input.form.querySelector('[data-command-fields]').innerHTML=commandFields(state,input.value);
   syncFriends(input.form,state);
 }
 if(input.name==='host'&&input.form?.dataset.op==='agent'){
   const form=input.form;
   const name=form.elements.name;
   if(!name.value.trim()||name.value===name.defaultValue){
     name.defaultValue=hostName(input.value);name.value=name.defaultValue;
   }
   updateHostForm(form);
 }
 if(input.name==='access'&&input.checked&&input.form?.dataset.op==='agent')input.form.querySelector('[data-access-limits]').open=true;
});
function updateResend(){
 const button=document.querySelector('[data-op="email-resend"] button');
 if(!button||!emailRequest)return;
 const remaining=emailRequest.retryAt-Date.now();
 button.disabled=remaining>0;
 const status=document.querySelector('[data-resend-status]');
 status.textContent=remaining>0?(emailRequest.resent?'Another link requested. ':'')+'You can request another link after one minute.':'';
 clearTimeout(resendTimer);
 if(remaining>0)resendTimer=setTimeout(updateResend,remaining);
}
document.addEventListener('submit',async event=>{
 const form=event.target;if(!form.dataset.op)return;event.preventDefault();
 const button=event.submitter;if(button)button.disabled=true;
 const d=new FormData(form),op=form.dataset.op;const val=k=>String(d.get(k)??'');
 try{
  if(/^(password|deletion)-/.test(op)){await submitAccountAction(form,go,render);return;}
  if(op==='email-start'||op==='email-resend'){
   const body=op==='email-resend'?emailRequest?.body:{email:val('email').trim(),destination:openDotsAfterLogin?'agents/link/dots':'desk',
     ...(form.elements.inviteCode?{inviteCode:val('inviteCode').trim()}:{})};
   if(!body)return;
   await api('/auth/email/start','POST',body);
   if(!form.isConnected)return;
   emailRequest={body,retryAt:Date.now()+60000,resent:op==='email-resend'};go('signup/check');return;
  }
  if(op==='email-open'){
   await api('/auth/email/open','POST',{token:verificationToken});
   if(form.isConnected){verificationToken=null;history.replaceState(null,'','#signup/email');await render(true);}return;
  }
  if(op==='email-switch'){
   await api('/logout','POST',{});activeCommand=null;await render(true);return;
  }
  if(op==='signup'){
   const input=form.elements.handle;
   const candidate=input.value.trim().replace(/^@/,'');
   if(!/^[a-z][a-z0-9_]{2,39}$/i.test(candidate)||/^pv_/i.test(candidate))throw new Error('invalid_handle');
   const notice=state.notice;
   if(!policyAvailable(notice))return;
   if(!d.has('agreementAccepted'))throw new Error('agreement_required');
   const body={name:val('name'),handle:candidate,consentVersion:notice.version,consentAllowed:true,
     agreementAccepted:true,termsVersion:notice.termsVersion,privacyVersion:notice.privacyVersion};
   if(form.dataset.googleDraft)body.draftId=form.dataset.googleDraft;
   else if(form.dataset.emailDraft)Object.assign(body,{draftId:form.dataset.emailDraft,password:val('password')});
   else Object.assign(body,{email:val('email'),password:val('password')});
   if(form.elements.inviteCode)body.inviteCode=val('inviteCode').trim();
   let completed;
   try{completed=await api(form.dataset.googleDraft?'/auth/google/signup':'/signup','POST',body);}
   catch(error){
     if(!form.isConnected||route()[0]!=='signup')return;
     if(error.message==='notice_changed'){
       form.elements.agreementAccepted.checked=false;
       saveSignupDraft(form);
       await render();
       const checkbox=$('signup-agreement');
       if(checkbox)report(new Error('review_current_terms'),checkbox.form);
       return;
     }
     throw error;
   }
   forgetSignup();go(completed.destination||(openDotsAfterLogin?'agents/link/dots':'desk'));openDotsAfterLogin=false;return;
  }
  if(op==='google-link'){
   const completed=await api('/auth/google/link','POST',{password:val('password'),draftId:form.dataset.googleDraft});
   go(completed.destination);openDotsAfterLogin=false;return;
  }
  if(op==='login'){
   await api('/login','POST',{email:val('email'),password:val('password')});
   go(openDotsAfterLogin?'agents/link/dots':'desk');openDotsAfterLogin=false;return;
  }
  if(op==='find-friend'){
   const query=val('query').trim();
   if(shareCode(query)){
     await api('/friends','POST',{shareCode:query});announce('Friend request saved.');
   }else{
     let person;
     try{person=await api('/people/lookup','POST',{handle:query});}
     catch(e){
       if(!form.isConnected||form.elements.query.value.trim()!==query)return;
       if(e.message==='not_found'){
         $('person-match').textContent='No other person found. Check the full handle with your friend.';
         return;
       }
       throw e;
     }
     if(form.isConnected&&form.elements.query.value.trim()===query)$('person-match').innerHTML=personMatch(person,state);
     return;
   }
  }
  if(op==='change-handle'){
   try{await api('/me/handle','PUT',{handle:val('handle').trim(),previousHandle:form.dataset.previousHandle});}
   catch(error){
     if(error.message==='stale_handle'&&form.isConnected){
       const me=await api('/me');
       if(!form.isConnected)return;
       state.me=me;form.dataset.previousHandle=me.handle;
       $('current-handle').textContent='@'+me.handle;
     }
     throw error;
   }
   announce('Your public handle is saved.');await render();
   document.querySelector('.handle-editor summary')?.focus();return;
  }
  if(op==='incoming-agent'){await api('/me/incoming-agent','PUT',{agentId:val('agent')||null});announce(val('agent')?'Receiving agent saved.':'Receiving agent cleared.');}
  if(op==='friend-profile'){
   if(form.elements.newField.value.trim() && !addProfileField(form))return;
   const fields=selectedProfileFields(form);
   if(fields.length>12){report(new Error('profile_fields_limit'),form);return;}
   await api('/friends/'+form.dataset.id+'/profile','PUT',{revision:Number(form.dataset.revision),fields,dailyLimit:Number(val('dailyLimit'))});
   announce('Delegate profile saved.');
  }
  if(op==='grant'){await api('/friends/'+form.dataset.id+'/access','PUT',{revision:Number(form.dataset.revision),invite:d.has('invite')});announce('Sharing permissions saved.');}
  if(op==='consent'){await api('/consent','PUT',{revision:Number(form.dataset.revision),version:state.notice.version,allowed:val('consent')==='on'});announce('Processing preference saved.');}
  if(op==='agent'){
   const scopes=Object.keys(permissions).filter(k=>d.has(k));
   const b={name:val('name'),scopes,accessFriend:scopes.includes('access')?val('target')||null:null,accessFields:scopes.includes('access')?['invite','profile'].filter(k=>d.has('field-'+k)):[]};
   if(scopes.includes('access')&&(!b.accessFriend||!b.accessFields.length)){form.querySelector('[data-access-limits]').open=true;
    form.elements[b.accessFriend?'field-invite':'target'].focus();
    throw Object.assign(new Error('choose_limits'),{status:400});}
   const id=form.dataset.id;
   if(id)b.revision=Number(form.dataset.revision);
   else{b.host=val('host');if(cloudUnavailable(b.host))return;}
   const result=await api(id?'/agents/'+id:'/agents',id?'PUT':'POST',b);
   if(id){announce('Agent permissions saved.');await render();return;}
   history.replaceState(null,'','#agents');await render();
   showPairing(result);return;
  }
  if(op==='command'){
    const action=val('action'),friend=state.friends.find(f=>f.id===val('friend'));
    let intent={op:action};
    if(action==='inspect')intent.friend=friend.id;
    if(action==='allow'||action==='stop')intent={op:'grant',friend:friend.id,revision:friend.outgoing.revision,enabled:action==='allow'};
    await command({key:crypto.randomUUID(),agentId:val('agent'),intent});return;
  }
  await render();
  document.querySelector('form[data-op="'+op+'"] button[type=submit]')?.focus({preventScroll:true});
 }catch(e){report(e,form);}finally{
  if(button?.isConnected)button.disabled=op==='agent'&&cloudUnavailable(form.elements.host?.value);
 }
});
document.addEventListener('click',async event=>{
 const el=event.target.closest('button,a');if(!el)return;
 if(el.matches('.skip')){event.preventDefault();$('main').focus();return;}
 if(el.matches('.landing-jump')&&el.hash===location.hash&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
   event.preventDefault();
   focusLandingSection(route()[1]);
   return;
 }
 try{
  if(el.hasAttribute('data-add-field')){addProfileField(el.form);return;}
  if(el.hasAttribute('data-google-start')){
   el.disabled=true;
   try{
    const entry=route()[0]==='login'?'login':'signup';
    const destination=state.google?.destination||(openDotsAfterLogin?'agents/link/dots':'desk');
    const start=await api('/auth/google/start','POST',{entry,destination});
    location.assign(start.url);
   }catch(error){el.disabled=false;report(error,el.form);}
   return;
  }
  if(el.matches('[data-add-friend]'))document.querySelector('input[name=query]')?.focus();
  if(el.dataset.sendHandle){
    el.disabled=true;
    try{await api('/friends','POST',{handle:el.dataset.sendHandle});announce('Friend request saved.');await render();}
    finally{if(el.isConnected)el.disabled=false;}
    return;
  }
  if(el.dataset.copySetup){
   const input=$(el.dataset.copySetup);
   if(!input?.isConnected)return;
   const reference=el.dataset.proposal?' Proposal reference: '+el.dataset.proposal:'';
   const question=input.querySelector('.prompt-question');
   try{
     await navigator.clipboard.writeText((input.value??question?.textContent??input.textContent)+reference);
     el.textContent='Copied';announce('Copied to clipboard.');
   }
   catch{
     if(reference&&!input.querySelector('.manual-reference')){
       const detail=document.createElement('span');
       detail.className='manual-reference';detail.textContent=reference;input.append(detail);
     }
     input.focus();
     if(input.select)input.select();
     else{
       const range=document.createRange();range.selectNodeContents(input);
       const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
     }
     announce('Selection ready. Use your copy shortcut.');
   }
   return;
  }
  if(el.dataset.openMuse){
   const agent=state.agents.find(a=>a.id===el.dataset.openMuse);
   if(agent)showPairing(agent);
   return;
  }
  if(el.dataset.issueToken){
   const agent=state.agents.find(a=>a.id===el.dataset.issueToken);
   if(!agent||agent.host!=='muse'||cloudUnavailable(agent.host))return;
   el.disabled=true;
   try{
     const {agent:paired,token}=await api('/agents/'+agent.id+'/hosted','POST',{revision:agent.revision});
     state.agents=state.agents.map(a=>a.id===agent.id?{...a,...paired}:a);
     showPairing(paired,token);
   }catch(error){
     if(error.message!=='renew_pairing')throw error;
     $('overlay').close();go('agent/'+agent.id);announce('Setup expired. Generate a new code to continue.');
   }finally{if(el.isConnected)el.disabled=false;}
   return;
  }
  if(el.dataset.recheckProtection){
   const panel=el.closest('[data-connection-id]');
   el.disabled=true;
   try{
     const agents=await api('/agents');
     if(!panel.isConnected)return;
     const agent=agents.find(a=>a.id===panel.dataset.connectionId);
     if(!agent){await render();return;}
     state.agents=agents;
     const open=panel.querySelector('.protected-chat')?.open;
     panel.outerHTML=connectionPanel(agent,pilot());
     const next=document.querySelector('.connection-panel');
     if(open && next?.querySelector('.protected-chat'))next.querySelector('.protected-chat').open=true;
     next?.querySelector('[data-recheck-protection]')?.focus({preventScroll:true});
     announce(agent.isolationVerified?'Credential isolation verified.':'Waiting for a protected connector.');
   }finally{if(el.isConnected)el.disabled=false;}
   return;
  }
  if(el.dataset.checkAgent){
   const id=el.dataset.checkAgent;
   const agents=await api('/agents'),agent=agents.find(a=>a.id===id);
   if(!agent){go('agents');return;}
   state.agents=agents;
   if(agent.verifiedAt)refreshConnectionPanel(agent);
   announce(agent.verifiedAt?'Connection verified for '+agent.name+'.':'Waiting for '+agent.name+' to call PocketVegas.');
   return;
  }
  if(el.dataset.renew){
   const a=state.agents.find(a=>a.id===el.dataset.renew);
   const result=await api('/agents/'+a.id+'/pairing','POST',{revision:a.revision});
   await render();showPairing(result);return;
  }
  if(el.matches('[data-retry]')){
    const details=el.closest('[data-op="signup"]');
    if(details)saveSignupDraft(details);
    await render();return;
  }
  if(el.matches('.close'))$('overlay').close();
  if(el.matches('[data-logout]')){await api('/logout','POST',{});activeCommand=null;go('login');}
  if(el.dataset.decision){
    const f=state.friends.find(f=>f.id===el.dataset.id),decision=el.dataset.decision;
    const body={decision,revision:f.revision};
    if(decision==='accepted')body.invite=el.closest('.incoming-friend').querySelector('[name=allow-invites]').checked;
    el.disabled=true;
    try{await api('/friends/'+f.id,'PUT',body);announce(decision==='accepted'?'Friend request accepted.':'Friend request declined.');await render();}
    finally{if(el.isConnected)el.disabled=false;}
  }
  if(el.dataset.disconnect){const a=state.agents.find(a=>a.id===el.dataset.disconnect);confirmation('Disconnect '+a.name+'?','Its credential will stop working immediately.','Disconnect',async()=>{await api('/agents/'+a.id,'DELETE',{revision:a.revision});history.replaceState(null,'','#agents');});}
  if(el.dataset.receipt){
   const r=state.receipts.find(r=>r.id===el.dataset.receipt);
   if(r){
    const next=receiptAdvice(r.outcome,'console');
    const details=rows=>'<dl class="receipt-details">'+rows.map(([k,v])=>'<div><dt>'+k+'</dt><dd>'+h(v)+'</dd></div>').join('')+'</dl>';
    modal('Decision receipt',details([['Result',receiptLine(r)],['With',r.friend]])+(next?'<p>'+h(next)+'</p>':'')+
     '<p class="receipt-note">Both participants receive the result. The room’s dialogue stays off this receipt and is discarded when the room closes.</p>'+
     '<details class="request-details"><summary>Technical details</summary>'+details([['Proposal reference',r.proposal],['Receipt ID',r.id]])+'</details>');
   }
  }
  if(el.dataset.decline||el.dataset.withdraw){const id=el.dataset.decline||el.dataset.withdraw,r=state.requests.find(q=>q.id===id);const action=el.dataset.decline?'decline':'withdraw';await api('/requests/'+id+'/approval','PUT',{revision:r.revision,decision:action});await render();}
 }catch(e){report(e);}
});
function refreshConnectionPanel(agent){
 const panel=document.querySelector('[data-connection-id]');
 if(panel?.dataset.connectionId!==agent.id||panel.dataset.connectionState===stateLabel(agent))return;
 const checking=panel.querySelector('[data-check-agent]')===document.activeElement;
 panel.outerHTML=connectionPanel(agent,pilot());
 if(checking){
   const title=document.querySelector('.connection-panel h2');title.tabIndex=-1;title.focus({preventScroll:true});
 }
}
let watchingConnection=false;
async function watchConnection(){
 const panel=document.querySelector('[data-connection-id]');
 if(!panel||document.hidden||$('overlay').open||watchingConnection)return;
 const previous=state.agents?.find(a=>a.id===panel.dataset.connectionId);
 if(!previous||previous.verifiedAt||previous.state!=='linked')return;
 watchingConnection=true;
 try{
   const agent=(await api('/agents')).find(a=>a.id===previous.id);
   if(!panel.isConnected||!agent?.verifiedAt)return;
   state.agents=state.agents.map(a=>a.id===agent.id?agent:a);
   refreshConnectionPanel(agent);
   announce('Connection verified for '+agent.name+'.');
 }catch{ /* The manual check can display the API error. */ }
 finally{watchingConnection=false;}
}

function landingSectionTarget(section){
 if(section==='example'||section==='receipts'){
   const button=$(section==='receipts'?'example-receipts-tab':'example-start');
   button.click();
   return button;
 }
 if(section==='schedule'||section==='dinner')return $('schedule');
 if(section==='privacy')return $('privacy-summary');
 return null;
}
function focusLandingSection(section){
 const target=landingSectionTarget(section)||$('landing-title');
 target.focus({preventScroll:true});
 if(target.id==='landing-title')scrollTo(0,0);
 else target.scrollIntoView({block:'start'});
}
window.addEventListener('hashchange',()=>{
 const [view,section]=route(),main=$('main');
 if(main.classList.contains('landing')&&!main.hasAttribute('aria-busy')&&(!view||view==='home')){
   focusLandingSection(section);
   return;
 }
 void render(true);
});
let readingAgentReceipt=false;
async function ownerReceipt(r){
 const known=state.receipts.find(item=>item.id===r.id);
 if(!known||known.kind==='meeting'||state.meetings.some(m=>m.id===r.id)){
   try{
     const m=await api('/meetings/'+r.id);
     return {text:meetingStatus(m)+' · '+m.friend,recheck:m.status==='agreed'&&!m.findTime};
   }catch(e){if(e.status!==404)throw e;}
 }
 return {text:receiptLine(r)+' · '+r.friend,recheck:false};
}
async function refreshAgentReceipt(){
 const output=$('chat-result'),agent=document.querySelector('form[data-op=command] select[name=agent]')?.value;
 if(!output||!agent||readingAgentReceipt||output.dataset.command)return;
 readingAgentReceipt=true;
 try{
  const receipt=await api('/agents/'+agent+'/last-delivery');
  const recheck=output.dataset.recheck&&Date.now()>=Number(output.dataset.recheck);
  if(receipt&&output.isConnected&&!output.dataset.command&&document.querySelector('form[data-op=command] select')?.value===agent&&(output.dataset.receipt!==receipt.id||recheck)){
    const summary=await ownerReceipt(receipt);
    if(output.isConnected&&!output.dataset.command&&document.querySelector('form[data-op=command] select')?.value===agent){
      if(output.textContent!==summary.text)output.textContent=summary.text;
      output.dataset.receipt=receipt.id;
      if(summary.recheck)output.dataset.recheck=String(Date.now()+5000);
      else delete output.dataset.recheck;
    }
  }
 }catch{}finally{readingAgentReceipt=false;}
}
document.addEventListener('change',event=>{
 if(event.target.matches('form[data-op=command] select[name=agent]')){
  const output=$('chat-result');output.textContent='';delete output.dataset.command;delete output.dataset.receipt;delete output.dataset.recheck;void refreshAgentReceipt();
 }
});

// Poll public state only. Preserve a draft, an open receipt, and keyboard focus.
async function refreshRequests(){
 const [rawView,id]=route(),view=rawView||'desk';
 if(polling||!state.me||!['desk','requests'].includes(view)||id||document.hidden||
   document.querySelector('dialog[open]')||$('main').hasAttribute('aria-busy'))return;
 const stamp=generation;polling=true;
 try{
  const decisions=await loadDecisions(state);
  const {requests,receipts,meetings}=decisions;
  if(stamp!==generation||document.querySelector('dialog[open]'))return;
  if(requests===state.requests&&receipts===state.receipts&&meetings===state.meetings)return false;
  const meetingIds=new Set(meetings.map(m=>m.id));
  const arrived=receipts.filter(r=>r.kind!=='meeting'&&!meetingIds.has(r.id)&&!state.receipts.some(old=>old.id===r.id));
  const changedMeetings=meetings.filter(m=>!state.meetings.some(old=>old.id===m.id&&old.status===m.status));
  state={...state,...decisions};
  const template=document.createElement('template');
  template.innerHTML=view==='desk'?desk(state):requestsPage(state,false);
  const selector=view==='desk'?'.receipt-section':'.columns > .stack';
  const current=$('main').querySelector(selector),fresh=template.content.querySelector(selector);
  if(!current||!fresh)return;
  const focus=document.activeElement;
  for(const summary of current.querySelectorAll('details[open] > [data-chat-choice]')){
    const copy=fresh.querySelector('[data-chat-choice="'+CSS.escape(summary.dataset.chatChoice)+'"]');
    if(copy)copy.parentElement.open=true;
  }
  const controls='a[href],button[data-receipt],button[data-withdraw],button[data-decline],button[data-copy-setup],[data-chat-choice]';
  const wasInside=current.contains(focus)&&focus.matches(controls);
  current.replaceWith(fresh);
  if(view==='requests'){
    const hint=$('main').querySelector('.owner-next'),updated=template.content.querySelector('.owner-next');
    if(hint && updated && !hint.isEqualNode(updated)){
      const restore=hint.contains(focus);
      hint.replaceWith(updated);
      if(restore)(updated.querySelector('a,button')||$('main').querySelector('h1')).focus({preventScroll:true});
    }
  }
  if(arrived.length)announce(arrived.length===1?'Decision receipt ready for '+arrived[0].friend+'.':'New decision receipts are ready.');
  else if(changedMeetings.length){const m=changedMeetings[0];announce(changedMeetings.length===1?'Meeting with '+m.friend+'. '+meetingStatus(m)+'.':'Meeting requests updated.');}
  if(focus?.isConnected&&focus!==document.body)focus.focus({preventScroll:true});
  else if(wasInside){
    const control=[...fresh.querySelectorAll(controls)].find(e=>
      focus.dataset.copySetup?e.dataset.copySetup===focus.dataset.copySetup:e.isEqualNode(focus));
    (control||$('main').querySelector('h1'))?.focus({preventScroll:true});
  }
  return true;
 }catch(e){if(e.status===401)void render();}finally{polling=false;}
}

// Keep the search field and its results in place. Reuse pending invitation
// controls so a refresh cannot erase a permission choice before acceptance.
async function refreshFriendship(){
 const [view,id]=route();
 if(!['friends','friend'].includes(view)||!state.me||polling||document.hidden||
   document.querySelector('dialog[open]')||$('main').hasAttribute('aria-busy'))return;
 const stamp=generation;polling=true;
 try{
   const friends=await api('/friends');
   if(stamp!==generation || location.hash.slice(1).split('/')[0]!==view || document.querySelector('dialog[open]'))return;
   const before=state.friends;
   if(JSON.stringify(friends)===JSON.stringify(before))return false;
   state={...state,friends};
   const fresh=document.createElement('template');
   if(view==='friends'){
     fresh.innerHTML=friendsPage(state);
     const list=$('friend-list'),next=fresh.content.querySelector('#friend-list');
     if(!list||!next)return;
     const focused=document.activeElement;
     const link=focused?.closest('a[href]'),wasInside=list.contains(focused);
     for(const candidate of next.querySelectorAll('[data-invite-row]')){
       const old=list.querySelector('[data-invite-row="'+CSS.escape(candidate.dataset.inviteRow)+'"]');
       if(old && old.isEqualNode(candidate))candidate.replaceWith(old);
     }
     list.replaceWith(next);
     // A moved node can still be connected after its focus has been lost.
     if(wasInside){
       const control=focused.isConnected?focused:link&&Array.from(next.querySelectorAll('a[href]')).find(a=>a.hash===link.hash && a.textContent===link.textContent);
       (control||$('main').querySelector('h1'))?.focus({preventScroll:true});
     }
   }else{
     const current=friends.find(f=>f.id===id&&f.state==='accepted');
     if(!current){await render();return true;}
     fresh.innerHTML=friendDetail(state,id);
     const reverse=document.querySelector('[data-reverse-grant]');
     if(reverse)reverse.replaceWith(fresh.content.querySelector('[data-reverse-grant]'));
     const form=document.querySelector('[data-op="grant"]');
     if(form && !form.dataset.edited){
       form.elements.invite.checked=current.outgoing.invite;
       form.dataset.revision=String(current.outgoing.revision);
     }
   }
   announce('Friendships and permissions updated.');
   return true;
 }catch(error){if(error.status===401)void render();}
 finally{polling=false;}
}
function refreshVisibleView(){
 const [view]=route();
 return ['friends','friend'].includes(view)?refreshFriendship():refreshRequests();
}

let idleDelay=1200;
async function scheduleRefresh(){
 const changed=await refreshVisibleView();
 idleDelay=changed?1200:Math.min(5000,idleDelay*1.4);
 setTimeout(scheduleRefresh,idleDelay*(0.8+Math.random()*0.4));
}
function startUpdates(){
 setInterval(watchConnection,3000);
 setInterval(()=>{if(!document.hidden)void refreshAgentReceipt();},1500);
 document.addEventListener('visibilitychange',refreshVisibleView);
 window.addEventListener('focus',refreshVisibleView);
 setTimeout(scheduleRefresh,1200);
}
void render();
$('overlay').addEventListener('close',()=>{if(!$('overlay').open)$('dialog-body').replaceChildren();});
