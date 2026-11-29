// Owner-side name matching. An agent supplies the owner's words, never a path
// into their profile or a request to copy text out of a broader record.
export const freeBusyField='pv_free_busy';
const busyKeys=['free_busy','availability','availability_status'];
const allowedKey=k=>typeof k==='string' && /^[a-z][a-z0-9_]{0,31}$/.test(k) &&
  !['constructor','prototype','room_opening','pv_independent_fields',freeBusyField].includes(k);
const normalize=s=>s.toLowerCase().trim().replace(/^my\s+/,'').replace(/[_-]+/g,' ').replace(/\s+/g,' ');
const categories=[
  ['food preferences','dietary preferences','food preference','dietary preference','dining preferences'],
  ['cuisine','favorite cuisine','favourite cuisine','cuisine preferences'],
  ['budget','spending budget'],
  ['appointment details','appointment titles','event titles','event details'],
  ['availability','free busy','free or busy','free/busy','availability status']
];
function names(phrase){
  const text=normalize(phrase);
  return categories.find(group=>group.includes(text))??[text];
}
export function knownCategory(phrase){return categories.some(group=>group.includes(normalize(phrase)));}
export function fieldLabel(key){
  return key===freeBusyField?'free/busy availability':key.replaceAll('_',' ');
}
export function sourceKeys(keys){
  return [...new Set(keys.filter(allowedKey))].sort();
}
export function requestedSourceKeys(fields){
  return [...new Set(fields.flatMap(key=>key===freeBusyField?busyKeys:key==='room_opening'?[]:[key]))];
}
export function freeBusyValue(source){
  const keys=busyKeys.filter(key=>Object.hasOwn(source,key));
  if(keys.length!==1)return;
  const value=source[keys[0]];
  if(typeof value!=='string')return;
  const status=value.trim().toLowerCase();
  if(['free','available'].includes(status))return 'free';
  if(['busy','unavailable'].includes(status))return 'busy';
}
export function resolveCategory(phrase,keys,{remove=false}={}){
  const terms=names(phrase);
  if(terms.includes('free busy')){
    if(remove)return keys.filter(k=>k===freeBusyField || busyKeys.includes(k));
    return keys.includes(freeBusyField)?[freeBusyField]:[];
  }
  return keys.filter(key=>terms.includes(normalize(key)));
}
