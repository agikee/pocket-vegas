import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {caldav} from '../examples/owner-agent/caldav-provider.mjs';

const slot={start:'2090-02-01T15:00:00.000Z',durationMinutes:30};
const peer={handle:'@robin'};
const freeBusy=busy=>['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:VFREEBUSY',
  'DTSTART:20900201T150000Z','DTEND:20900201T153000Z',busy,'END:VFREEBUSY','END:VCALENDAR',''].join('\r\n');

async function provider(t){
  const state={report:freeBusy(''),events:new Map(),writes:0,dropAfterWrite:false,pending:false};
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const data=Buffer.concat(chunks).toString();
    if(req.headers.authorization!=='Basic '+Buffer.from('aster:synthetic').toString('base64')){
      res.writeHead(401).end();return;
    }
    if(req.method==='REPORT'){
      assert.equal(req.url,'/aster/');
      assert.match(data,/start="20900201T150000Z" end="20900201T153000Z"/);
      res.writeHead(200,{'Content-Type':'text/calendar'}).end(state.report);return;
    }
    if(req.method==='GET'){
      const event=state.events.get(req.url);
      res.writeHead(event?200:404).end(event);return;
    }
    if(req.method==='PUT'){
      assert.equal(req.headers['if-none-match'],'*');
      if(state.events.has(req.url)){res.writeHead(412).end();return;}
      state.writes++;
      const params=state.pending?'':'SCHEDULE-STATUS=1.2;';
      state.events.set(req.url,data.replace('ATTENDEE;RSVP=TRUE:', 'ATTENDEE;'+params+'RSVP=TRUE:'));
      if(state.dropAfterWrite){state.dropAfterWrite=false;res.destroy();return;}
      res.writeHead(201).end();return;
    }
    res.writeHead(405).end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const config={calendarUrl:'http://127.0.0.1:'+server.address().port+'/aster/',username:'aster',
    password:'synthetic',organizer:'aster@example.invalid',contacts:{robin:'robin@example.invalid'}};
  const key=randomUUID(),object='/aster/'+key+'.ics';
  const run=(op,overrides={})=>caldav(config,{op,slot,key,peer,...overrides});
  return {state,run,key,object,config};
}

test('owner CalDAV source respects non-overlap, private busy times and ambiguous provider responses',async t=>{
  const {state,run}=await provider(t);
  for(const [period,expected] of [
    ['',true],['FREEBUSY:20900201T140000Z/20900201T150000Z',true],
    ['FREEBUSY:20900201T153000Z/20900201T154500Z',true],
    ['FREEBUSY:20900201T150000Z/20900201T150100Z',false],
    ['FREEBUSY;FBTYPE=BUSY-TENTATIVE:20900201T143000Z/PT45M',false],
    ['FREEBUSY:20900201T140000Z/PT1H',true],
    ['FREEBUSY;FBTYPE=FREE:20900201T150000Z/20900201T153000Z',true],
  ]){
    state.report=freeBusy(period);
    assert.deepEqual(await run('availability'),{available:expected});
  }
  state.report=freeBusy('FREEBUSY:20900201T152000Z/20900201T160000Z');
  assert.deepEqual(await run('book'),{confirmed:false});
  assert.equal(state.writes,0);
  for(const incomplete of ['<html></html>',freeBusy('').replace('END:VFREEBUSY','')]){
    state.report=incomplete;
    await assert.rejects(run('availability'));
  }
});

test('a lost write response reconciles the same delivered calendar invitation, including concurrent retries',async t=>{
  const {state,run,key}=await provider(t);
  state.dropAfterWrite=true;
  await assert.rejects(run('book'));
  const confirmation={confirmed:true,eventId:key+'@pocketvegas'};
  assert.deepEqual(await Promise.all([run('book'),run('book'),run('lookup_booking')]),Array(3).fill(confirmation));
  assert.equal(state.writes,1);
});

test('without verified delivery to the intended recipient an organizer copy is insufficient',async t=>{
  const {state,run,object}=await provider(t);
  state.pending=true;
  assert.deepEqual(await run('lookup_booking'),{confirmed:false});
  assert.equal(state.writes,0);
  assert.deepEqual(await run('book'),{confirmed:false});
  const original=state.events.get(object);
  const delivered=original.replace('ATTENDEE;','ATTENDEE;SCHEDULE-STATUS=1.2;');
  for(const invalid of [
    original,
    delivered.replace('STATUS=1.2','STATUS=5.0'),
    delivered.replace('STATUS=1.2','STATUS=1.1'),
    delivered.replace('STATUS=1.2','STATUS=1.2;PARTSTAT=DECLINED'),
    delivered.replace('STATUS=1.2','STATUS=1.2;SCHEDULE-STATUS=5.0'),
    original.replace('ATTENDEE;','ATTENDEE;CN="Robin;SCHEDULE-STATUS=1.2";SCHEDULE-STATUS=5.0;'),
    delivered.replace('DTSTART:20900201T150000Z','DTSTART:20900201T160000Z'),
    delivered.replace('20900201T153000Z','20900201T153100Z'),
    delivered.replace('UID:','UID:another-'),
    delivered.replace('robin@example.invalid','another@example.invalid'),
    delivered.replace('aster@example.invalid','another@example.invalid'),
    delivered.replace('END:VEVENT','STATUS:CANCELLED\r\nEND:VEVENT')
  ]){
    state.events.set(object,invalid);
    assert.deepEqual(await run('book'),{confirmed:false});
  }
  state.events.set(object,delivered.replace('ATTENDEE;','ATTENDEE;CN="Robin: Example; friend";'));
  assert.equal((await run('lookup_booking')).confirmed,true);
  assert.equal(state.writes,1);
  await assert.rejects(run('book',{peer:{handle:'someone-else'}}),/contact/);
});

test('the adapter requires encrypted transport to non-loopback providers',async t=>{
  const {config,key}=await provider(t);
  await assert.rejects(caldav({...config,calendarUrl:'http://host.example.invalid/'},
    {op:'book',slot,peer,key}),/HTTPS or loopback/);
});
