import assert from 'node:assert/strict';
import test from 'node:test';
import {client} from './harness.js';
import {enrolled} from './enrolled.js';
import {ownerNextAction} from '../public/assets/readiness.js';
import {supportsAction} from '../public/assets/onboarding.js';
import {requestsPage} from '../public/assets/requests.js';

test('owner suggestions require permission, verified identity and actual host capabilities',()=>{
  const state={me:{consent:{allowed:true}},agents:[],friends:[],notice:{},requests:[],receipts:[]};
  const peer={id:'friend',state:'accepted',peer:{name:'Robin',handle:'robin'},incoming:{invite:true}};
  state.friends.push(peer);
  assert.match(requestsPage(state,false),/Link your agent/);
  assert.doesNotMatch(requestsPage(state,false),/Schedule a meeting/);
  const agent={id:'one',name:'Owner CLI',host:'muse',state:'linked',verifiedAt:'2026-11-26',scopes:['requests','receipts']};
  state.agents.push(agent);
  assert.equal(supportsAction('muse','requests'),false);
  assert.equal(supportsAction('muse','receipts'),false);
  assert.equal(supportsAction('muse','friends'),true);
  assert.equal(ownerNextAction(state).title,'Connect a practice chat');
  agent.host='codex';agent.verifiedAt=null;
  assert.equal(ownerNextAction(state).title,'Check connection');
  agent.verifiedAt='2026-11-26';agent.scopes=['friends'];
  assert.equal(ownerNextAction(state).title,'Allow decision tools');
  agent.scopes=['requests','receipts'];state.me.consent.allowed=false;
  assert.equal(ownerNextAction(state).title,'Review processing consent');
  state.me.consent.allowed=true;
  assert.equal(ownerNextAction(state).prompt,'Pick a dinner spot with the practice agent.');
  state.receipts.push({});
  assert.equal(ownerNextAction(state).title,'Finish protected setup');
  agent.isolationVerified=true;
  assert.equal(ownerNextAction(state).title,'Set up your private source');
  agent.sourceReady=true;
  assert.equal(ownerNextAction(state).title,'Coordinate with Robin');
  peer.canRouteMeeting=true;
  assert.equal(ownerNextAction(state).prompt,'Find a time for dinner with @robin tomorrow.');
  peer.incoming.invite=false;
  assert.equal(ownerNextAction(state).title,'Connect with a friend');
});


test('next action stays within one paired agent and host grants expose only supported actions',async t=>{
  const x=await enrolled(t);
  const scopes=['friends','requests','receipts'];
  const muse=await x.a.call('/agents','POST',{name:'Hosted management',host:'muse',scopes});
  assert.deepEqual(muse.scopes,['friends']);
  const changed=await x.a.call('/agents/'+muse.id,'PUT',{name:muse.name,scopes:['receipts'],revision:muse.revision});
  assert.deepEqual(changed.scopes,[]);

  const local=await x.a.call('/agents','POST',{name:'My Claude Code',host:'claude-code',scopes:['requests','receipts']});
  const {token}=await x.a.call('/pair','POST',{code:local.pairingCode});
  const paired=client(x.api.origin,token);
  const path='/connector/next-action/';
  assert.equal((await paired.call(path+'practice')).title,'Check connection');
  await paired.call('/connector/status');
  assert.equal((await paired.call(path+'practice')).title,'Try a practice decision');
  assert.equal((await paired.call(path+'friend')).title,'Finish protected setup');
  await paired.call('/connector/isolation','PUT',{verified:true});
  assert.equal((await paired.call(path+'friend')).title,'Finish protected setup');
  const hint=await paired.call(path+'protected-friend');
  assert.equal(hint.title,'Review friendship in your console');
  assert.doesNotMatch(JSON.stringify(hint),/Robin Reed|Assistant A|dining_preferences/);
  assert.equal((await x.a.raw(path+'practice')).status,403);
});
