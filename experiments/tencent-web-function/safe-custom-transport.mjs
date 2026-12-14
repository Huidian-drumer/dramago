import {lookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';

export const CUSTOM_MAX_TIMEOUT_MS=180_000;
export const CUSTOM_MAX_REQUEST_BYTES=512_000;
export const CUSTOM_MAX_RESPONSE_BYTES=160_000;

// Deliberately conservative: public IPv4 unicast, or currently allocated global
// IPv6 unicast without special-purpose/documentation/transition ranges. Neither
// IP literals nor DNS-to-private fallbacks are useful for a public SaaS proxy.
const blocked4=new BlockList();
for(const [network,bits]of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],
  ['192.88.99.0',24],['192.168.0.0',16],['192.175.48.0',24],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked4.addSubnet(network,bits,'ipv4');
blocked4.addAddress('168.63.129.16','ipv4'); // Cloud infrastructure virtual address.
const global6=new BlockList();global6.addSubnet('2000::',3,'ipv6');
const blocked6=new BlockList();
for(const [network,bits]of [['2001::',23],['2001:db8::',32],['2002::',16],['2620:4f:8000::',48],['3ffe::',16],['3fff::',20]])blocked6.addSubnet(network,bits,'ipv6');
const forbiddenSuffixes=['localhost','local','internal','home','lan','test','invalid','example','onion','alt','arpa'];

class CustomTransportError extends Error{
  constructor(code,status=400,outcomeUnknown=false){super(code);this.code=code;this.status=status;this.outcomeUnknown=outcomeUnknown;}
}
function failure(code,status=400,outcomeUnknown=false){return new CustomTransportError(code,status,outcomeUnknown);}
function rejectEndpoint(){throw failure('CUSTOM_ENDPOINT_REJECTED');}

export function isPublicAddress(address){
  if(typeof address!=='string'||address.includes('%'))return false;
  const family=isIP(address);
  if(family===4)return !blocked4.check(address,'ipv4');
  if(family!==6||address.includes('.')||!global6.check(address,'ipv6')||blocked6.check(address,'ipv6'))return false;
  const [left,right]=address.toLowerCase().split('::'),head=left?left.split(':'):[],tail=right?right.split(':'):[];
  const words=(right===undefined?head:[...head,...Array(8-head.length-tail.length).fill('0'),...tail]).map(word=>parseInt(word,16));
  // ISATAP embeds IPv4 in a global prefix's interface identifier. Refuse both
  // universal/local-bit encodings rather than allowing an IPv4 tunnel bypass.
  return !([0,0x200].includes(words[4])&&words[5]===0x5efe);
}

export function validateCustomEndpoint(value){
  if(typeof value!=='string'||value.length>2048||!value.startsWith('https://')||!/^\S+$/u.test(value)
    ||!/^[\x21-\x7e]+$/u.test(value)||/[\\?#]/u.test(value))rejectEndpoint();
  let url;try{url=new URL(value);}catch{rejectEndpoint();}
  const authority=value.slice(8).split('/')[0];
  if(url.protocol!=='https:'||url.username||url.password||authority.includes('@')||authority.includes('%')
    ||(url.port&&url.port!=='443')||url.search||url.hash)rejectEndpoint();
  const hostname=url.hostname;
  if(hostname.length>253||isIP(hostname)||hostname.includes(':')||hostname.endsWith('.'))rejectEndpoint();
  const labels=hostname.split('.');
  if(labels.length<2||labels.some(label=>!label||label.length>63||!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label))
    ||!/[a-z]/u.test(labels.at(-1))||forbiddenSuffixes.some(suffix=>hostname===suffix||hostname.endsWith(`.${suffix}`)))rejectEndpoint();
  return url.href;
}

function requestInput(options){
  if(!options||options.method!=='POST'||typeof options.body!=='string'||Buffer.byteLength(options.body)>CUSTOM_MAX_REQUEST_BYTES)throw failure('CUSTOM_REQUEST_INVALID');
  let supplied;try{supplied=new Headers(options.headers);}catch{throw failure('CUSTOM_REQUEST_INVALID');}
  if([...supplied.keys()].some(key=>!['authorization','content-type','accept'].includes(key))
    ||supplied.get('content-type')!=='application/json'||(supplied.has('accept')&&supplied.get('accept')!=='application/json')
    ||!/^Bearer [\x21-\x7e]{1,1000}$/u.test(supplied.get('authorization')||''))throw failure('CUSTOM_REQUEST_INVALID');
  const timeoutMs=options.timeoutMs??CUSTOM_MAX_TIMEOUT_MS;
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>CUSTOM_MAX_TIMEOUT_MS)throw failure('CUSTOM_REQUEST_INVALID');
  const signal=options.signal;
  if(signal!==undefined&&(!signal||typeof signal.aborted!=='boolean'||typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function'))throw failure('CUSTOM_REQUEST_INVALID');
  return{timeoutMs,signal,body:options.body,headers:{authorization:supplied.get('authorization'),'content-type':'application/json',accept:'application/json','accept-encoding':'identity'}};
}

function abortable(pending,signal,abortError){
  return new Promise((resolve,reject)=>{
    const aborted=()=>{signal.removeEventListener('abort',aborted);reject(abortError());};
    if(signal.aborted){aborted();return;}
    signal.addEventListener('abort',aborted,{once:true});
    Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',aborted);resolve(value);},error=>{signal.removeEventListener('abort',aborted);reject(error);});
  });
}

function safeRetryAfter(value){
  return typeof value==='string'&&(/^\d{1,8}$/u.test(value)
    ||/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(value))?value:null;
}

// Node API references: https://nodejs.org/api/dns.html#dnspromiseslookuphostname-options
// https://nodejs.org/api/https.html#httpsrequesturl-options-callback
// This fetch-compatible boundary is intentionally narrower than general fetch:
// no arbitrary headers, agent, proxy, TLS settings, redirects or retries.
export function createSafeCustomTransport({resolveAll=lookup,request=httpsRequest}={}){
  if(typeof resolveAll!=='function'||typeof request!=='function')throw failure('CUSTOM_REQUEST_INVALID');
  return async function customFetch(endpoint,options){
    const url=new URL(validateCustomEndpoint(endpoint)),input=requestInput(options);
    const controller=new AbortController();let timedOut=false,sent=false;
    const abortError=()=>failure(timedOut?'PROVIDER_TIMEOUT':'CUSTOM_REQUEST_ABORTED',timedOut?504:499,sent);
    const externalAbort=()=>controller.abort();
    input.signal?.addEventListener('abort',externalAbort,{once:true});
    if(input.signal?.aborted)externalAbort();
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},input.timeoutMs);
    try{
      if(controller.signal.aborted)throw abortError();
      let records;
      try{records=await abortable(Promise.resolve().then(()=>resolveAll(url.hostname,{all:true,verbatim:true})),controller.signal,abortError);}
      catch(error){if(error instanceof CustomTransportError)throw error;throw failure('CUSTOM_DNS_FAILED',502);}
      if(controller.signal.aborted)throw abortError();
      if(!Array.isArray(records)||records.length<1||records.length>64||records.some(record=>!record
        ||![4,6].includes(record.family)||isIP(record.address)!==record.family||!isPublicAddress(record.address)))throw failure('CUSTOM_ENDPOINT_NOT_PUBLIC');
      // Copy the selected address: neither DNS rebinding nor mutation of resolver
      // records may change this connection after the all-answer validation.
      const selected={address:records[0].address,family:records[0].family};
      const pinnedLookup=(hostname,configuration,callback)=>{
        if(hostname!==url.hostname){callback(failure('CUSTOM_ENDPOINT_REJECTED'));return;}
        if(configuration?.all)callback(null,[{...selected}]);else callback(null,selected.address,selected.family);
      };
      return await new Promise((resolve,reject)=>{
        let settled=false,outgoing,incoming,bytes=0;const chunks=[];
        const finish=(error,value)=>{
          if(settled)return;settled=true;controller.signal.removeEventListener('abort',aborted);
          if(error){incoming?.destroy();outgoing?.destroy();reject(error);}else resolve(value);
        };
        const aborted=()=>finish(abortError());
        controller.signal.addEventListener('abort',aborted,{once:true});
        if(controller.signal.aborted){aborted();return;}
        try{
          outgoing=request({protocol:'https:',hostname:url.hostname,port:443,path:url.pathname,method:'POST',
            headers:input.headers,agent:false,family:selected.family,autoSelectFamily:false,lookup:pinnedLookup,
            servername:url.hostname,rejectUnauthorized:true,minVersion:'TLSv1.2',maxHeaderSize:16_384,signal:controller.signal},response=>{
            incoming=response;if(settled){response.destroy();return;}
            response.on('error',()=>finish(failure('NETWORK_ERROR',504,sent)));
            response.on('aborted',()=>finish(failure('NETWORK_ERROR',504,sent)));
            response.on('close',()=>{if(!response.complete)finish(failure('NETWORK_ERROR',504,sent));});
            if(!Number.isInteger(response.statusCode)||response.statusCode<200||response.statusCode>599){finish(failure('PROVIDER_RESPONSE_INVALID',502));return;}
            if(response.statusCode>=300&&response.statusCode<=399){finish(failure('CUSTOM_REDIRECT_REJECTED',502));return;}
            if(response.headers['content-encoding']&&response.headers['content-encoding']!=='identity'){finish(failure('PROVIDER_RESPONSE_INVALID',502));return;}
            const declared=response.headers['content-length'];
            if(declared!==undefined&&(!/^\d+$/u.test(String(declared))||Number(declared)>CUSTOM_MAX_RESPONSE_BYTES)){finish(failure('PROVIDER_RESPONSE_TOO_LARGE',502));return;}
            response.on('data',part=>{
              if(settled)return;
              const chunk=Buffer.from(part);bytes+=chunk.byteLength;
              if(bytes>CUSTOM_MAX_RESPONSE_BYTES){finish(failure('PROVIDER_RESPONSE_TOO_LARGE',502));return;}
              chunks.push(chunk);
            });
            response.on('end',()=>{
              if(settled)return;
              const headers={'content-type':'application/json'},retryAfter=safeRetryAfter(response.headers['retry-after']);
              if(retryAfter)headers['retry-after']=retryAfter;
              try{finish(null,new Response([204,205].includes(response.statusCode)?null:Buffer.concat(chunks),{status:response.statusCode,headers}));}
              catch{finish(failure('PROVIDER_RESPONSE_INVALID',502));}
            });
          });
          outgoing.on('error',()=>finish(controller.signal.aborted?abortError():failure('NETWORK_ERROR',504,sent)));
          outgoing.on('upgrade',(_response,socket)=>{socket?.destroy();finish(failure('PROVIDER_RESPONSE_INVALID',502));});
          sent=true;outgoing.end(input.body);
        }catch{finish(failure('NETWORK_ERROR',504,sent));}
      });
    }finally{
      clearTimeout(timer);input.signal?.removeEventListener('abort',externalAbort);
    }
  };
}
