import { ensure,Problem } from './input.js';

export const chatgptClient='https://chatgpt.com/oauth/client.json';
export const chatgptCallback='https://chatgpt.com/connector_platform_oauth_redirect';

export function sharedPluginLink(value){
  if(!value)return null;
  const url=URL.parse(value);
  ensure(url?.protocol==='https:'&&url.origin==='https://chatgpt.com'&&!url.username&&!url.password&&url.pathname!=='/',500,'invalid_dots_plugin_url');
  return url.href;
}

// Only ChatGPT's stable client is supported. No caller-supplied URL is fetched.
export function dotsClientRegistry(fetchDocument=fetch){
  let validUntil=0,pending;
  async function validateMetadata(){
    let response,doc;
    try{
      response=await fetchDocument(chatgptClient,{redirect:'error',signal:AbortSignal.timeout(4000),credentials:'omit'});
      if(!response.ok)throw new Error();
      doc=await response.json();
    }catch{throw new Problem(503,'dots_metadata_unavailable');}
    const methods=doc?.token_endpoint_auth_methods_supported??[doc?.token_endpoint_auth_method];
    ensure(doc?.client_id===chatgptClient&&Array.isArray(doc.redirect_uris)&&doc.redirect_uris.includes(chatgptCallback)&&
      Array.isArray(methods)&&methods.includes('none')&&Array.isArray(doc.grant_types)&&doc.grant_types.includes('authorization_code')&&
      Array.isArray(doc.response_types)&&doc.response_types.includes('code'),400,'invalid_client');
    const cache=response.headers.get('cache-control')||'';
    const age=Number(/(?:^|,)\s*max-age=(\d+)\b/i.exec(cache)?.[1]||0);
    if(!/no-store|no-cache/i.test(cache))validUntil=Date.now()+Math.min(age,300)*1000;
  }
  return async id=>{
    if(id==='pocketvegas-dots')return;
    ensure(id===chatgptClient,400,'invalid_client');
    if(Date.now()<validUntil)return;
    pending??=validateMetadata().finally(()=>{pending=undefined;});
    await pending;
  };
}
