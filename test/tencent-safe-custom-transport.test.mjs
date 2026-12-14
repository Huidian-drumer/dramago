import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createSafeCustomTransport,validateCustomEndpoint,isPublicAddress} from '../experiments/tencent-web-function/safe-custom-transport.mjs';

const endpoint='https://llm.example.com/v1/chat/completions';
const options=()=>({method:'POST',headers:{authorization:'Bearer synthetic-custom-key', 'content-type':'application/json'},body:'{"messages":[]}'});
function fixture({addresses=[{address:'93.184.216.34',family:4}],status=200,chunks=['{"ok":true}'],headers={},failure=null,stall=false,beforeConnect=()=>{},cutoff=null}={}){
  const calls=[],lookups=[],responses=[];
  const request=(configuration,callback)=>{
    const outgoing=new EventEmitter();outgoing.destroyed=false;
    outgoing.destroy=()=>{outgoing.destroyed=true;};
    outgoing.end=body=>{calls.push({configuration,body,outgoing});queueMicrotask(()=>{
      if(stall)return;
      if(failure){outgoing.emit('error',new Error(failure));return;}
      beforeConnect();configuration.lookup(configuration.hostname,{all:false},(error,address,family)=>lookups.push({error,address,family}));
      const incoming=new EventEmitter();incoming.statusCode=status;incoming.headers=headers;incoming.complete=false;incoming.destroyed=false;
      incoming.destroy=()=>{incoming.destroyed=true;};responses.push(incoming);callback(incoming);
      for(const chunk of chunks){if(incoming.destroyed)break;incoming.emit('data',Buffer.from(chunk));}
      if(!incoming.destroyed&&cutoff){incoming.emit(cutoff,...(cutoff==='error'?[new Error('private-response-failure')]:[]));return;}
      if(!incoming.destroyed){incoming.complete=true;incoming.emit('end');incoming.emit('close');}
    });};
    return outgoing;
  };
  let dnsCalls=0;
  const transport=createSafeCustomTransport({resolveAll:async(host,configuration)=>{dnsCalls++;assert.equal(host,'llm.example.com');assert.deepEqual(configuration,{all:true,verbatim:true});return addresses;},request});
  return{transport,calls,lookups,responses,dnsCalls:()=>dnsCalls};
}

test('custom endpoint accepts only bounded canonical HTTPS public DNS names on443',()=>{
  assert.equal(validateCustomEndpoint(endpoint),endpoint);
  assert.equal(validateCustomEndpoint('https://LLM.EXAMPLE.COM:443/v1/chat/completions'),endpoint);
  const bad=['http://llm.example.com/v1','https://llm.example.com:8443/v1','https://llm.example.com/v1?key=x',
    'https://llm.example.com/v1?','https://llm.example.com/v1#','https://user:pass@llm.example.com/v1','https://@llm.example.com/v1',
    'https://127.0.0.1/v1','https://2130706433/v1','https://0x7f000001/v1','https://127.1/v1','https://[::1]/v1',
    'https://[2606:4700:4700::1111]/v1','https://localhost/v1','https://api.localhost/v1','https://api.local/v1',
    'https://metadata.google.internal/v1','https://api.lan/v1','https://api.invalid/v1','https://llm.example.com./v1',
    'https://llm..example.com/v1','https://-api.example.com/v1','https://llm.example.com\\@127.0.0.1/v1',
    ' https://llm.example.com/v1','https://llm.example.com/\nprivate','https://'+ 'a'.repeat(64)+'.com/v1',
    'https://'+Array(5).fill('a'.repeat(60)).join('.')+'/v1','https://llm.example.com/'+'x'.repeat(2050)];
  for(const value of bad)assert.throws(()=>validateCustomEndpoint(value),error=>error.code==='CUSTOM_ENDPOINT_REJECTED',value);
});

test('address policy rejects private, metadata, special, documentation, mapped and tunneled addresses',()=>{
  for(const address of ['8.8.8.8','1.1.1.1','93.184.216.34','2606:4700:4700::1111','2001:4860:4860::8888'])assert.equal(isPublicAddress(address),true,address);
  for(const address of ['0.0.0.0','0.8.8.8','10.1.2.3','100.64.0.1','100.100.100.200','100.127.255.255','127.0.0.1',
    '169.254.169.254','169.254.0.1','172.16.0.1','172.31.255.255','192.0.0.9','192.0.2.1','192.88.99.1','192.168.1.1',
    '192.31.196.1','192.52.193.1','192.175.48.1','198.18.1.1','198.19.255.255','198.51.100.5','203.0.113.1','224.0.0.1','239.255.255.255','240.0.0.1','255.255.255.255',
    '168.63.129.16','::','::1','::ffff:127.0.0.1','::ffff:8.8.8.8','::8.8.8.8','64:ff9b::808:808','64:ff9b:1::808:808',
    '100::1','2001::1','2001:2::1','2001:10::1','2001:20::1','2001:db8::1','2002:0808:0808::1','3fff::1',
    '3ffe::1','2001:4860::5efe:7f00:1','2001:4860::200:5efe:7f00:1','2001:4860::127.0.0.1',
    '2620:4f:8000::1','fc00::1','fd00:ec2::254','fe80::1','fe80::1%lo','ff02::1','invalid','1.2.3.999'])assert.equal(isPublicAddress(address),false,address);
});

test('pinning copies DNS answers before a later mutation or rebind can change the socket destination',async()=>{
  const record={address:'93.184.216.34',family:4},f=fixture({addresses:[record],beforeConnect:()=>{record.address='127.0.0.1';}});
  await f.transport(endpoint,options());assert.equal(f.lookups[0].address,'93.184.216.34');assert.equal(f.dnsCalls(),1);
});

test('all DNS answers must be public and family-consistent before any connection or key is sent',async()=>{
  for(const addresses of [[],[{address:'127.0.0.1',family:4}], [{address:'93.184.216.34',family:4},{address:'169.254.169.254',family:4}],
    [{address:'2606:4700:4700::1111',family:6},{address:'::ffff:127.0.0.1',family:6}], [{address:'8.8.8.8',family:6}],
    [{address:'2001:4860:4860::8888',family:4}],Array(65).fill({address:'8.8.8.8',family:4})]){
    const f=fixture({addresses});await assert.rejects(()=>f.transport(endpoint,options()),error=>error.code==='CUSTOM_ENDPOINT_NOT_PUBLIC');assert.equal(f.calls.length,0);
  }
});

test('vetted DNS is pinned to one TLS connection with original hostname verification and no agent/proxy/retry',async()=>{
  for(const selected of [{address:'93.184.216.34',family:4},{address:'2606:4700:4700::1111',family:6}]){
    const f=fixture({addresses:[selected]}),response=await f.transport(endpoint,options());
    assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});assert.equal(f.dnsCalls(),1);assert.equal(f.calls.length,1);
    const config=f.calls[0].configuration;
    assert.equal(config.hostname,'llm.example.com');assert.equal(config.servername,'llm.example.com');assert.equal(config.port,443);
    assert.equal(config.rejectUnauthorized,true);assert.equal(config.agent,false);assert.equal(config.autoSelectFamily,false);
    assert.equal(config.family,selected.family);assert.equal(config.path,'/v1/chat/completions');assert.equal(config.protocol,'https:');
    assert.equal(config.headers['accept-encoding'],'identity');assert.equal(config.headers.host,undefined);assert.equal(config.checkServerIdentity,undefined);
    assert.equal(f.lookups[0].address,selected.address);assert.equal(f.lookups[0].family,selected.family);
    await new Promise((resolve,reject)=>config.lookup('llm.example.com',{all:true},(error,records)=>{if(error)return reject(error);assert.deepEqual(records,[selected]);resolve();}));
    await new Promise(resolve=>config.lookup('changed.example.com',{},error=>{assert.equal(error.code,'CUSTOM_ENDPOINT_REJECTED');resolve();}));
    assert.equal(f.dnsCalls(),1);
  }
});

test('redirects and raw upstream headers do not escape the transport or trigger another request',async()=>{
  for(const status of [301,302,303,307,308]){
    const f=fixture({status,headers:{location:'https://127.0.0.1/private'}});
    await assert.rejects(()=>f.transport(endpoint,options()),error=>error.code==='CUSTOM_REDIRECT_REJECTED'&&!error.message.includes('127.0.0.1'));
    assert.equal(f.calls.length,1);assert.equal(f.responses[0].destroyed,true);
  }
  const f=fixture({status:429,headers:{'set-cookie':'private-header',server:'private-server','retry-after':'12'}});
  const response=await f.transport(endpoint,options());assert.equal(response.status,429);assert.equal(response.headers.get('retry-after'),'12');
  assert.equal(response.headers.get('set-cookie'),null);assert.equal(response.headers.get('server'),null);
});

test('response bytes are bounded on declared and streamed sizes and compressed data is refused',async()=>{
  for(const setup of [{headers:{'content-length':'160001'}},{chunks:['x'.repeat(80000),'y'.repeat(80001)]}]){
    const f=fixture(setup);await assert.rejects(()=>f.transport(endpoint,options()),error=>error.code==='PROVIDER_RESPONSE_TOO_LARGE');
    assert.equal(f.responses[0].destroyed,true);
  }
  const exact=fixture({chunks:['x'.repeat(160000)]});assert.equal((await(await exact.transport(endpoint,options())).text()).length,160000);
  const gzip=fixture({headers:{'content-encoding':'gzip'}});await assert.rejects(()=>gzip.transport(endpoint,options()),error=>error.code==='PROVIDER_RESPONSE_INVALID');
});

test('DNS, TLS and socket failures expose only constant error codes and never retry',async()=>{
  const sentinel='synthetic-key-private-diagnostic';let requests=0;
  const dns=createSafeCustomTransport({resolveAll:async()=>{throw new Error(sentinel);},request:()=>{requests++;}});
  await assert.rejects(()=>dns(endpoint,options()),error=>error.code==='CUSTOM_DNS_FAILED'&&!JSON.stringify(error).includes(sentinel)&&error.message==='CUSTOM_DNS_FAILED');assert.equal(requests,0);
  const f=fixture({failure:sentinel});await assert.rejects(()=>f.transport(endpoint,options()),error=>error.code==='NETWORK_ERROR'&&error.outcomeUnknown===true&&!error.message.includes(sentinel));assert.equal(f.calls.length,1);
});

test('response interruption preserves an unknown outcome and destroys the connection without exposing raw exceptions',async()=>{
  for(const cutoff of ['error','aborted','close']){
    const f=fixture({cutoff});await assert.rejects(()=>f.transport(endpoint,options()),error=>error.code==='NETWORK_ERROR'&&error.outcomeUnknown===true&&!error.message.includes('private'));
    assert.equal(f.calls.length,1);assert.equal(f.calls[0].outgoing.destroyed,true);
  }
});

test('one180second maximum deadline includes DNS and response and aborts without reconnecting',async()=>{
  const pending=createSafeCustomTransport({resolveAll:()=>new Promise(()=>{}),request:()=>assert.fail('DNS timeout must not connect')});
  await assert.rejects(()=>pending(endpoint,{...options(),timeoutMs:5}),error=>error.code==='PROVIDER_TIMEOUT'&&error.outcomeUnknown===false);
  const f=fixture({stall:true});await assert.rejects(()=>f.transport(endpoint,{...options(),timeoutMs:5}),error=>error.code==='PROVIDER_TIMEOUT'&&error.outcomeUnknown===true);assert.equal(f.calls[0].outgoing.destroyed,true);
  const aborted=new AbortController();aborted.abort(new Error('private-abort-reason'));
  await assert.rejects(()=>f.transport(endpoint,{...options(),signal:aborted.signal}),error=>error.code==='CUSTOM_REQUEST_ABORTED'&&!error.message.includes('private'));
  const active=new AbortController(),g=fixture({stall:true}),task=g.transport(endpoint,{...options(),signal:active.signal});
  await new Promise(resolve=>setImmediate(resolve));active.abort();await assert.rejects(()=>task,error=>error.code==='CUSTOM_REQUEST_ABORTED'&&error.outcomeUnknown===true);
  for(const timeoutMs of [0,-1,180001,Infinity,'1000'])await assert.rejects(()=>f.transport(endpoint,{...options(),timeoutMs}),error=>error.code==='CUSTOM_REQUEST_INVALID');
});

test('custom transport accepts only a bounded POST JSON body and fixed safe request headers',async()=>{
  for(const extra of [{method:'GET'},{body:'x'.repeat(512001)}, {headers:{...options().headers,host:'127.0.0.1'}},
    {headers:{...options().headers,'proxy-authorization':'secret'}},{headers:{...options().headers,'content-type':'text/plain'}},
    {headers:{...options().headers,authorization:'Bearer bad\r\nheader'}},{headers:{'content-type':'application/json'}}]){
    const f=fixture();await assert.rejects(()=>f.transport(endpoint,{...options(),...extra}),error=>error.code==='CUSTOM_REQUEST_INVALID');assert.equal(f.dnsCalls(),0);assert.equal(f.calls.length,0);
  }
});
