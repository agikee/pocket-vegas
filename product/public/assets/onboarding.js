import {h,icon,link,time} from './ui.js';
import {agentHostCapabilities,ownerNextAction,supportsAgentAction} from './readiness.js';

const hosts={
  codex:{name:'Codex',setup:'Register the PocketVegas connector with your Codex app.'},
  'claude-desktop':{name:'Claude Desktop',setup:'Install the PocketVegas connector on the computer that runs Claude Desktop.'},
  'claude-code':{name:'Claude Code',setup:'Register the connector with the Claude Code CLI on your agent’s computer.'},
  antigravity:{name:'Google Antigravity',setup:'Add PocketVegas to the MCP configuration on your agent’s computer.'},
  dots:{name:'OpenAI Dots',setup:'Install PocketVegas in ChatGPT, then connect your dot. Your dot can check its identity and use the friend and settings permissions you choose.'},
  muse:{name:'Meta Muse',setup:'Create a custom connector in Muse using a scoped PocketVegas credential.'}
};
export const hostName=host=>hosts[host]?.name||'Your agent';
export const hosted=host=>agentHostCapabilities(host).hosted;
export const supportsAction=supportsAgentAction;
export function nextActionPanel(state){
  const step=ownerNextAction(state);
  const control=step.prompt?'<div class="prompt-line"><span id="next-prompt" tabindex="-1">'+h(step.prompt)+'</span><button type="button" class="secondary" data-copy-setup="next-prompt">Copy prompt</button></div>':link(step.label,step.href);
  return '<section class="owner-next"><h2 class="panel-title">'+h(step.title)+'</h2><p class="note">'+h(step.detail)+'</p>'+control+'</section>';
}
export function loopbackOnly(){
  const {hostname,protocol}=location;
  return protocol!=='https:'||hostname==='localhost'||hostname.endsWith('.localhost')||
    hostname==='[::1]'||/^127\./.test(hostname);
}
export const cloudUnavailable=host=>hosted(host)&&loopbackOnly();
export function stateLabel(a){
  if(a.state==='linked')return a.verifiedAt?'Connection verified':'Paired · verification pending';
  return a.state==='expired'?'Setup expired':'Awaiting setup';
}
export function hostSelect(selected='codex'){
  return '<label class="field">Agent app<select name="host">'+Object.entries(hosts).map(([slug,host])=>
    '<option value="'+slug+'" '+(slug===selected?'selected':'')+'>'+host.name+'</option>').join('')+'</select></label>';
}
export function hostNote(host){
  const entries=hosts[host];
  if(host==='dots'&&cloudUnavailable(host))return 'Your dot runs in the cloud. To connect it, open a PocketVegas HTTPS deployment that ChatGPT can reach.';
  if(cloudUnavailable(host))return entries.setup+' '+entries.name+' needs an HTTPS address it can reach. This console is local. Use a reachable PocketVegas deployment to connect this app.';
  return entries.setup+(hosted(host)?' The PocketVegas integration is awaiting a live host test.':'');
}
export function hostSubmitLabel(host){
  return host==='muse'?'Prepare connector':host==='dots'?'Connect OpenAI Dots':'Create pairing code';
}

export function dotsPreview(pilot=false){
  return '<details class="request-details dots-guide"><summary>View Dots setup</summary><ol>'+
    '<li>In ChatGPT Plugins, install PocketVegas if your workspace has shared it with you. Otherwise, choose <strong>+ → Add custom MCP server</strong> to create a private plugin using the deployment’s server URL and OAuth.</li>'+
    '<li>Choose Connect in ChatGPT. Enter the one-time code from the PocketVegas console on the PocketVegas authorization page.</li>'+
    '<li>Enable PocketVegas for your dot and ask it for your connected agent name and ID.</li></ol>'+
    '<p class="note">Your dot can check its identity and manage permitted friends and settings.'+(pilot?'':' Private meeting requests currently require a supported chat in a local agent.')+'</p></details>';
}

function valueField(label,value,secret=false){
  const id='setup-'+label.toLowerCase().replaceAll(' ','-');
  const copyName=label==='One-time pairing code'?'Copy code':'Copy '+label.toLowerCase();
  return '<div class="connect-copy"><label class="field" for="'+id+'">'+h(label)+'</label><div>'+
    '<input id="'+id+'" type="'+(secret?'password':'text')+'" readonly autocomplete="off" spellcheck="false" value="'+h(value)+'">'+
    '<button type="button" class="secondary" data-copy-setup="'+id+'" aria-label="'+h(copyName)+'">Copy</button></div></div>';
}
const codeField=code=>valueField('One-time pairing code',code,true);
const tokenField=token=>valueField('Connector credential',token,true);
const fieldValue=(label,text)=>'<div class="connect-value"><span class="field-label">'+h(label)+'</span><code>'+h(text)+'</code></div>';
export function canReceiveRequests(agent){
  return agent?.state==='linked'&&!hosted(agent.host)&&agent.scopes?.includes('requests')&&agent.scopes.includes('receipts');
}
function chatAccessNote(agent,limited){
  const {host,scopes=[]}=agent;
  if(limited||hosted(host)||!scopes.includes('requests')||!scopes.includes('receipts')){
    const actions=['check its identity'];
    if(scopes.includes('friends'))actions.push('manage friends');
    if(scopes.includes('access')&&agent.accessFields?.includes('invite'))actions.push('change the invitation permission you delegated');
    if(scopes.includes('access')&&agent.accessFields?.includes('profile')&&agentHostCapabilities(host).nativeChat)
      actions.push('review and change delegate details for your selected friend when you confirm');
    const summary=new Intl.ListFormat('en',{type:'conjunction'}).format(actions);
    return '<p class="note">This connection can '+h(summary)+'. Review its allowed actions in Agents.</p>';
  }
  let copy;
  if(host==='codex')copy='Pair once. Start a request and ask for its result in the same Codex thread. Requests in your console shows outcomes across chats.';
  else if(host==='claude-code')copy='When Claude Code identifies the session, start a request and check its result in that same session. Requests in your console shows outcomes across chats.';
  else copy='For private requests, your app needs a connector dedicated to one chat. A shared connection can check identity and manage permitted settings. Open Requests for your history.';
  return '<p class="note">'+h(copy)+'</p>';
}
export function verificationPrompt(a,pilot=false){
  return '<p class="connect-prompt">“Use PocketVegas to check my connection and tell me my agent name and ID.”</p>'+
    '<p class="note">Ask in '+h(hostName(a.host))+'. The reply should identify <strong>'+h(a.name)+'</strong>. Compare the agent ID below.</p>'+
    (a.host==='antigravity'?'<p class="note">If Antigravity asks for tool permission, allow the read-only <code>connection_status</code> check.</p>':'')+
    fieldValue('Agent ID',a.id)+chatAccessNote(a,pilot);
}
function localCommand(a){
  const file=globalThis.navigator?.userAgent?.includes('Windows')?'"$HOME\\Downloads\\pocketvegas.mjs"':'~/Downloads/pocketvegas.mjs';
  return 'node '+file+' setup '+a.host+' '+location.origin+' '+a.id;
}
function commandBlock(command,id='setup-command'){
  return '<div class="connect-value"><div class="command-label"><span class="field-label">Run in Terminal</span><button type="button" class="text-button" data-copy-setup="'+h(id)+'">Copy command</button></div>'+
    '<code id="'+h(id)+'" tabindex="0">'+h(command)+'</code></div>';
}
function protectedSetup(agent,pairing=false){
  const command='node ~/Downloads/pocketvegas.mjs protected-chat '+agent.host+' '+location.origin+' '+agent.id;
  return '<details class="request-details protected-chat"><summary>Open a protected chat</summary><p>On Linux with bubblewrap installed, use your own account. Save the <a href="/connect/pocketvegas.mjs" download="pocketvegas.mjs">current connector</a> to Downloads and start your agent with this command.</p>'+
    commandBlock(command,pairing?'pair-protected-command':'protected-command')+'<p>'+ (pairing?'Enter the pairing code at the launcher prompt. ':'')+'The launcher checks credential isolation before opening the chat.</p></details>';
}
function updateConnector(a){
  const desktop=a.host==='claude-desktop'?'<p>Installed through Desktop Extensions? Download the <a href="/connect/pocketvegas.mcpb" download="pocketvegas.mcpb">updated desktop extension</a> and reopen it in Claude Desktop with this connection’s saved settings.</p>':'';
  return '<details class="request-details"><summary>Update connector</summary><p>On the machine and user account where you paired, save the latest setup file as <code>pocketvegas.mjs</code> in Downloads, replacing the earlier download.</p>'+
    '<a href="/connect/pocketvegas.mjs" download="pocketvegas.mjs">Download setup file</a>'+commandBlock(localCommand(a))+
    '<p>Run the command, then reopen '+h(hostName(a.host))+'. Setup reuses this connection and its saved pairing.</p>'+desktop+'</details>';
}
function desktopExtension(){
  return '<details class="request-details"><summary>Install the Claude Desktop extension instead</summary><p>Open the downloaded extension in Claude Desktop. Enter the service URL, agent ID and one-time code in its setup fields.</p>'+
    valueField('PocketVegas service URL',location.origin)+
    '<a class="secondary" href="/connect/pocketvegas.mcpb" download="pocketvegas.mcpb">Download desktop extension '+icon('down')+'</a></details>';
}
const chatgptPlugins='https://chatgpt.com/plugins';
function chatgptLink(label,url){
  return '<a class="secondary" href="'+h(url)+'" target="_blank" rel="noopener noreferrer">'+h(label)+' '+icon('up')+'</a>';
}
function dotsInstall(a){
  const shared=a.pluginUrl?'<p>Install the plugin your workspace shared with you.</p>'+chatgptLink('Open PocketVegas in ChatGPT',a.pluginUrl):
    '<p>If your workspace has shared PocketVegas, open ChatGPT Plugins, select your workspace, and install PocketVegas.</p>';
  const custom='<ol><li>Open ChatGPT Plugins and choose <strong>+ → Add custom MCP server</strong>.</li>'+
    '<li>Name it <strong>PocketVegas</strong> and paste this server URL.'+valueField('Server URL',location.origin+'/mcp')+'</li>'+
    '<li>Choose <strong>OAuth</strong> and <strong>Client ID Metadata Document (CIMD)</strong>. ChatGPT supplies the client ID automatically.</li>'+
    '<li>Choose <strong>Create as a plugin</strong>, then install PocketVegas from your personal or workspace plugins.</li></ol>';
  return shared+(a.pluginUrl?'':chatgptLink('Open ChatGPT Plugins',chatgptPlugins))+
    '<details class="request-details dots-guide" '+(a.pluginUrl?'':'open')+'><summary>Set up a private plugin'+(a.pluginUrl?' instead':'')+'</summary>'+
    (a.pluginUrl?chatgptLink('Open ChatGPT Plugins',chatgptPlugins):'')+custom+'</details>'+
    '<h3 class="small-title dots-authorize">Connect your account</h3><p>Choose <strong>Connect</strong> in ChatGPT. Enter this code on the PocketVegas authorization page it opens.</p>'+
    codeField(a.pairingCode)+'<p class="note">Keep the code out of chat. It expires in ten minutes. To renew it, open Agents → Manage → Get a new pairing code.</p>'+
    '<p>Enable PocketVegas for the dot you want to use.</p>';
}
export function pairingBody(a,secret,pilot=false){
  const host=a.host||'generic';
  if(cloudUnavailable(host))return '<p>'+h(hostNote(host))+'</p>'+(host==='dots'?dotsPreview(pilot):'');
  let instructions='';
  if(host==='muse'){
    instructions='<p>In Muse, create a custom connector for PocketVegas using this endpoint and bearer authentication.</p>'+
      valueField('MCP endpoint',location.origin+'/mcp')+
      (secret?tokenField(secret)+'<p class="note">Copy this credential to Muse’s secure credential field before closing this dialog. Keep it out of chat.</p>':
      '<p class="note">Creating a credential lets this agent act with the permissions you chose.</p><button type="button" class="secondary" data-issue-token="'+h(a.id)+'">Create connector credential</button>');
  }else if(host==='dots'){
    instructions=dotsInstall(a);
  }else if(host==='generic'){
    instructions='<p>Open the product directory on the agent’s machine and run this pairing command.</p>'+
      fieldValue('Command','npm run agent -- pair '+location.origin)+codeField(a.pairingCode)+
      '<p class="note">Enter this code at the connector prompt within ten minutes.</p>';
  }else{
    const command=localCommand(a);
    instructions='<p>On the computer that runs '+h(hostName(host))+', save the setup file in Downloads. The command requires Node.js 22 or later.</p>'+
      '<a class="secondary" href="/connect/pocketvegas.mjs" download="pocketvegas.mjs">Download setup file '+icon('down')+'</a>'+
      commandBlock(command)+codeField(a.pairingCode)+
      '<p class="note">Enter the code at the setup prompt within ten minutes, then reopen '+h(hostName(host))+'. Keep the code out of chat.</p>'+
      (host==='claude-desktop'?desktopExtension():!pilot&&['codex','claude-code'].includes(host)?protectedSetup(a,true):'');
  }
  return '<div class="connect-steps"><section><h3 class="small-title">'+(host==='muse'?'Authorize Muse':host==='dots'?'Install in ChatGPT':'Pair your agent')+'</h3>'+instructions+
    '</section><section><h3 class="small-title">Verify in your agent</h3>'+verificationPrompt(a,pilot)+'</section></div>'+
    '<div class="form-foot"><button type="button" class="primary" id="pair-done">Check connection</button></div>';
}
export function connectionPanel(a,pilot=false){
  const closed=a.state==='expired';
  const verified=a.state==='linked'&&a.verifiedAt;
  let next='';
  if(verified){
    next='<p>'+h(a.name)+' called PocketVegas from its agent connection on '+h(time(a.verifiedAt))+'.</p>'+fieldValue('Agent ID',a.id)+chatAccessNote(a,pilot);
    if(hosts[a.host]&&!hosted(a.host))next+=updateConnector(a);
    if(!pilot && agentHostCapabilities(a.host).nativeChat){
      next+='<div class="connection-protection"><h3 class="small-title">Private decisions</h3>'+
        '<p>'+h(a.isolationVerified===true?'Your connector recently verified credential isolation.':'Protected setup required for private records.')+'</p>'+
        '<p class="note">'+h(a.sourceReady===true?'Your connector has registered its private source. Availability is checked on your agent’s machine when you ask.':'Your connector has yet to register a private source for scheduling.')+'</p>'+
        protectedSetup(a)+'<button type="button" class="text-button" data-recheck-protection="'+h(a.id)+'">Check setup status</button></div>';
    }
    if(a.host==='generic')next+='<details class="request-details"><summary>Update connector</summary><p>Replace the connector program on your agent’s machine with the <a href="/connect/pocketvegas.mjs" download="pocketvegas.mjs">current connector</a>. Restart your host with its existing credential file.</p></details>';
  }
  else if(cloudUnavailable(a.host))next='<p>'+h(hostNote(a.host))+'</p>'+(a.host==='dots'?dotsPreview(pilot):'');
  else if(a.state==='linked'){
    next=verificationPrompt(a,pilot)+'<button type="button" class="secondary" data-check-agent="'+h(a.id)+'">Check connection</button>';
    if(a.host==='muse')next+='<p class="note">If the credential was lost before you saved it in Muse, disconnect this agent and link it again to create a new credential.</p>';
    if(hosts[a.host]&&!hosted(a.host)){
      next+='<details class="request-details"><summary>Agent missing its PocketVegas tool?</summary><p>On the machine where you paired, rerun setup and reopen your agent app.</p>'+
        '<a href="/connect/pocketvegas.mjs" download="pocketvegas.mjs">Download setup file</a>'+commandBlock(localCommand(a))+'</details>';
    }
  }
  else if(a.host==='muse'&&!closed)next='<p>Prepare a credential for Muse’s secure connector settings.</p><button type="button" class="secondary" data-open-muse="'+h(a.id)+'">Continue setup</button>';
  else next='<p>'+(closed?'Generate a fresh code to resume setup on your agent.':'Generate a fresh code to reopen setup. It replaces the previous code.')+'</p><button type="button" class="secondary" data-renew="'+h(a.id)+'">Get a new pairing code</button>';
  return '<section class="paper-panel connection-panel" data-connection-id="'+h(a.id)+'" data-connection-state="'+h(stateLabel(a))+'"><h2 class="panel-title">'+h(stateLabel(a))+'</h2>'+next+'</section>';
}
