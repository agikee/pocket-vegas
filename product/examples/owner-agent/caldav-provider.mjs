// Optional original-agent provider. This program and its secrets run on the
// owner's computer. The PocketVegas server does not call or package it.
import {readFile, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const utc = value => new Date(value).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const lines = body => body.replace(/\r?\n[ \t]/g,'').split(/\r?\n/);
function email(value){
  if(typeof value !== 'string' || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(value))
    throw Error('Invalid local calendar address');
  return value.toLowerCase();
}
function properties(body,component){
  const groups=[];
  let selected=null;
  const stack=[];
  for(const line of lines(body)){
    if(/^BEGIN:/i.test(line)){
      const name=line.slice(6).toUpperCase();
      stack.push(name);
      if(name===component && stack.length===2 && stack[0]==='VCALENDAR'){
        selected=[];groups.push(selected);
      }
    }else if(/^END:/i.test(line)){
      const name=line.slice(4).toUpperCase();
      if(stack.pop()!==name)throw Error('Incomplete calendar response');
      if(name===component)selected=null;
    }else if(selected && stack.length===2)selected.push(line);
  }
  if(stack.length)throw Error('Incomplete calendar response');
  return groups;
}

// In iCalendar, delimiters inside quoted parameter values are ordinary text.
// Treat only parameters on the actual ATTENDEE property as delivery evidence.
function parseProperty(line){
  let quoted=false,field='';
  const fields=[];
  for(let i=0;i<line.length;i++){
    const char=line[i];
    if(char==='"')quoted=!quoted;
    if(!quoted && (char===';' || char===':')){
      fields.push(field);
      if(char===':'){
        const [name,...params]=fields;
        return {name:name.toUpperCase(),params:params.map(p=>{
          const at=p.indexOf('=');
          return {name:p.slice(0,at).toUpperCase(),value:p.slice(at+1).replace(/^"(.*)"$/,'$1')};
        }),value:line.slice(i+1)};
      }
      field='';
    }else field+=char;
  }
  return null;
}
function periodInstant(value){
  const match=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value);
  if(!match)throw Error('Invalid free/busy timestamp');
  const [,year,month,day,hour,minute,second]=match;
  const instant=Date.parse(year+'-'+month+'-'+day+'T'+hour+':'+minute+':'+second+'Z');
  if(!Number.isFinite(instant)||utc(instant)!==value)throw Error('Invalid free/busy timestamp');
  return instant;
}
function periodOverlaps(value,start,end){
  const parts=value.split('/');
  if(parts.length!==2)throw Error('Invalid free/busy period');
  const from=periodInstant(parts[0]);
  let until;
  if(parts[1].startsWith('P')){
    const match=/^P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(parts[1]);
    if(!match || parts[1].endsWith('T'))throw Error('Invalid free/busy duration');
    const [weeks,days,hours,minutes,seconds]=match.slice(1).map(n=>Number(n||0));
    until=from+((((weeks*7+days)*24+hours)*60+minutes)*60+seconds)*1000;
  }else until=periodInstant(parts[1]);
  if(!Number.isSafeInteger(until) || until<=from)throw Error('Invalid free/busy end');
  return from<end && until>start;
}
function eventIdentity(body,expected){
  const groups=properties(body,'VEVENT');
  if(groups.length!==1)return false;
  const props=groups[0].map(parseProperty);
  if(props.some(p=>!p))return false;
  function sole(name){
    const matches=props.filter(p=>p.name===name);
    return matches.length===1?matches[0]:null;
  }
  const organizer=sole('ORGANIZER'),attendee=sole('ATTENDEE');
  if(sole('UID')?.value!==expected.uid || sole('DTSTART')?.value!==expected.start ||
     sole('DTEND')?.value!==expected.end || organizer?.value.toLowerCase()!=='mailto:'+expected.organizer ||
     attendee?.value.toLowerCase()!=='mailto:'+expected.attendee)return false;
  if(props.some(p=>p.name==='STATUS' && p.value.toUpperCase()==='CANCELLED'))return false;
  if(attendee.params.some(p=>p.name==='PARTSTAT' && p.value.toUpperCase()==='DECLINED'))return false;
  const statuses=attendee.params.filter(p=>p.name==='SCHEDULE-STATUS');
  if(statuses.length!==1)return false;
  // Positive delivery or a successful attendee reply per RFC 6638 section 3.2.9.
  return statuses[0].value==='1.2' || /^2\.\d+$/.test(statuses[0].value);
}
export async function caldav(config,{op,slot,key,peer}){
  const calendar=new URL(config.calendarUrl);
  if(calendar.username || calendar.password || calendar.search || calendar.hash ||
      (calendar.protocol!=='https:' && !(calendar.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(calendar.hostname))))
    throw Error('Use HTTPS or loopback for the private calendar');
  if(!calendar.pathname.endsWith('/'))calendar.pathname+='/';
  const authorization='Basic '+Buffer.from(config.username+':'+config.password).toString('base64');
  const call=(url,method,headers,body)=>fetch(url,{method,headers:{Authorization:authorization,...headers},
    body,redirect:'error',signal:AbortSignal.timeout(8000)});
  const t=Date.parse(slot.start);
  if(!Number.isFinite(t) || !Number.isInteger(slot.durationMinutes) ||
      slot.durationMinutes<1 || slot.durationMinutes>1440)throw Error('Invalid slot');
  const start=utc(t),end=utc(t+slot.durationMinutes*60000);
  async function free(){
    const body='<?xml version="1.0" encoding="utf-8"?>'+
      '<c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="'+start+'" end="'+end+'"/></c:free-busy-query>';
    const response=await call(calendar,'REPORT',{'Content-Type':'application/xml; charset=utf-8',Depth:'1'},body);
    if(!response.ok)throw Error('Free/busy lookup unavailable');
    const text=await response.text(),sets=properties(text,'VFREEBUSY');
    if(!sets.length || !/^BEGIN:VCALENDAR\r?$/im.test(text) || !/^END:VCALENDAR\r?$/im.test(text))
      throw Error('Invalid free/busy response');
    return !sets.some(props=>props.some(p=>{
      if(!/^FREEBUSY[;:]/i.test(p))return false;
      const prop=parseProperty(p);
      if(!prop)throw Error('Invalid free/busy property');
      if(prop.params.some(param=>param.name==='FBTYPE' && param.value.toUpperCase()==='FREE'))return false;
      return prop.value.split(',').some(period=>periodOverlaps(period,t,t+slot.durationMinutes*60000));
    }));
  }
  if(op==='availability')return {available:await free()};
  if(!['book','lookup_booking'].includes(op) || !/^[a-f0-9-]{36}$/i.test(key))throw Error('Unknown booking action');
  const handle=String(peer?.handle||'').replace(/^@/,'').toLowerCase();
  if(!Object.hasOwn(config.contacts||{},handle))throw Error('Owner has no calendar contact for this handle');
  const expected={uid:key+'@pocketvegas',start,end,organizer:email(config.organizer),attendee:email(config.contacts[handle])};
  const target=new URL(key+'.ics',calendar);
  async function inspect(){
    const response=await call(target,'GET',{Accept:'text/calendar'});
    if(response.status===404)return null;
    if(!response.ok)throw Error('Calendar readback unavailable');
    const verified=eventIdentity(await response.text(),expected);
    return verified?{confirmed:true,eventId:expected.uid}:{confirmed:false};
  }
  const existing=await inspect();
  if(existing)return existing;
  if(op==='lookup_booking' || t<=Date.now() || !await free())return {confirmed:false};
  const payload=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//PocketVegas//Owner Agent//EN','BEGIN:VEVENT',
    'UID:'+expected.uid,'DTSTAMP:'+utc(Date.now()),'DTSTART:'+start,'DTEND:'+end,'SUMMARY:Meeting',
    'ORGANIZER:mailto:'+expected.organizer,'ATTENDEE;RSVP=TRUE:mailto:'+expected.attendee,
    'END:VEVENT','END:VCALENDAR',''].join('\r\n');
  const response=await call(target,'PUT',{'If-None-Match':'*','Content-Type':'text/calendar; charset=utf-8'},payload);
  if(!response.ok && response.status!==412)throw Error('Calendar invitation write unavailable');
  return await inspect()??{confirmed:false};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const file=process.argv[2];if((await stat(file)).mode&0o077)throw Error('Calendar settings must be private');
    const config=JSON.parse(await readFile(file,'utf8'));
    const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);
    console.log(JSON.stringify(await caldav(config,JSON.parse(Buffer.concat(chunks)))));
  }catch{console.error('Owner calendar operation unavailable.');process.exitCode=1;}
}
