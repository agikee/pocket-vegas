import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { toolServer } from '../connector/mcp.js';

export async function respondMcp(api,req,res,resource,body){
  const server=toolServer(api);
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  try{
    await server.connect(transport);
    const request=new Request(resource,{method:'POST',headers:{'Content-Type':'application/json',Accept:req.headers.accept||'',
      ...(req.headers['mcp-protocol-version']?{'mcp-protocol-version':req.headers['mcp-protocol-version']}:{})},body:JSON.stringify(body)});
    const response=await transport.handleRequest(request);
    res.writeHead(response.status,{'Content-Type':response.headers.get('content-type')||'application/json'});res.end(await response.text());
  }finally{await server.close();}
}
