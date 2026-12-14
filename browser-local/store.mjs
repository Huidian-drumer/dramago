// One work aggregate is one atomic IndexedDB record. No SQL emulation.
export const DATABASE = 'dramago-browser-text-studio-v1';
export const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
export const uid = prefix => `${prefix}_${crypto.randomUUID()}`;
export const now = () => new Date().toISOString();
const copy = value => structuredClone(value);
export function normalizeStorageError(error){
  if(error?.name==='QuotaExceededError')return Object.assign(new Error('浏览器存储空间不足，本次写入已回滚。请先下载完整备份并释放此站点空间。'),{code:'STORAGE_QUOTA_EXCEEDED'});
  return error||new Error('IndexedDB 写入失败。');
}
// Legacy local/controlled mode remains readable until the production entrypoint
// explicitly requires an account. Binding an account never copies or claims it.
// These scopes isolate application access; a device/browser administrator can
// still inspect this origin's unencrypted IndexedDB data using browser tools.
let generation=0,accountRequired=false;
let activeScope=Object.freeze({database:DATABASE,generation,legacy:true});
const opening=new Map(),transactions=new Set();
function replaceScope(next){
  activeScope=next;
  for(const tx of transactions){try{tx.abort();}catch{/* A completed transaction cannot be aborted. */}}
}
export function requireAccountStorage(){
  if(!accountRequired){accountRequired=true;generation++;replaceScope(null);}
}
export function lockAccountStorage(){accountRequired=true;generation++;replaceScope(null);}
export function bindAccountStorage({subject,issuer}={}){
  if(typeof subject!=='string'||!subject.trim()||subject.length>2048||typeof issuer!=='string'||!issuer.trim()||issuer.length>2048)fail('ACCOUNT_STORAGE_IDENTITY_INVALID','作品存储需要服务端验证的稳定账户标识。');
  const database=`${DATABASE}:account:${encodeURIComponent(JSON.stringify([issuer,subject]))}`;
  accountRequired=true;
  if(activeScope?.database===database)return activeScope;
  const scope=Object.freeze({database,generation:++generation,legacy:false});replaceScope(scope);return scope;
}
export function captureStorageScope(){
  if(!activeScope)fail('ACCOUNT_STORAGE_LOCKED','请先登录以解锁此账户在当前浏览器中的作品。');
  return activeScope;
}
export function assertStorageScope(scope){
  if(!activeScope)fail('ACCOUNT_STORAGE_LOCKED','账户已退出，当前操作未继续读取或写入作品。');
  if(scope!==activeScope)fail('STORAGE_SCOPE_CHANGED','账户已切换，本次操作已停止，请在当前账户重新操作。');
  return scope;
}
export async function openStore(scope=captureStorageScope()){
  assertStorageScope(scope);
  const name=scope.database;
  if(!opening.has(name))opening.set(name,new Promise((resolve,reject)=>{
    const r=indexedDB.open(name,1);let blocked=false;
    r.onupgradeneeded=()=>{r.result.createObjectStore('works',{keyPath:'id'});r.result.createObjectStore('meta',{keyPath:'id'});};
    r.onsuccess=()=>{if(blocked){r.result.close();return;}r.result.onversionchange=()=>{r.result.close();opening.delete(name);};resolve(r.result);};
    r.onerror=()=>{opening.delete(name);reject(r.error);};
    r.onblocked=()=>{blocked=true;opening.delete(name);reject(Object.assign(new Error('请关闭旧标签页后重试数据库升级。'),{code:'DB_UPGRADE_BLOCKED'}));};
  }));
  const pending=opening.get(name);let db;
  try{db=await pending;}catch(e){if(opening.get(name)===pending)opening.delete(name);assertStorageScope(scope);throw e;}
  assertStorageScope(scope);return db;
}
// All requests finish at transaction completion, with immutable scope checks.
// Switching accounts synchronously aborts these transactions, including imports.
export async function withStorageTransaction(scope,storeName,mode,run){
  assertStorageScope(scope);const db=await openStore(scope);assertStorageScope(scope);
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(storeName,mode,mode==='readwrite'?{durability:'strict'}:undefined);
    const store=tx.objectStore(storeName);let result,error;transactions.add(tx);
    const abort=e=>{error=e;try{tx.abort();}catch{transactions.delete(tx);reject(normalizeStorageError(e));}};
    const guard=callback=>(...args)=>{try{assertStorageScope(scope);callback(...args);}catch(e){abort(e);}};
    tx.oncomplete=()=>{transactions.delete(tx);try{assertStorageScope(scope);resolve(result);}catch(e){reject(e);}};
    const failed=()=>{transactions.delete(tx);try{assertStorageScope(scope);}catch(e){error=e;}reject(normalizeStorageError(error||tx.error||new Error('IndexedDB 事务已回滚。')));};
    tx.onerror=failed;tx.onabort=failed;
    try{assertStorageScope(scope);run({store,tx,guard,setResult:value=>{result=value;}});}catch(e){abort(e);}
  });
}
export async function readWork(id,scope=captureStorageScope()){
  return withStorageTransaction(scope,'works','readonly',({store,guard,setResult})=>{const r=store.get(id);r.onsuccess=guard(()=>setResult(r.result||null));});
}
export async function listWorks(scope=captureStorageScope()){
  return withStorageTransaction(scope,'works','readonly',({store,guard,setResult})=>{const r=store.getAll();r.onsuccess=guard(()=>setResult(r.result.sort((a,b)=>b.updated_at.localeCompare(a.updated_at))));});
}
// Callback MUST be synchronous: no network or WebCrypto inside an IDB transaction.
export async function changeWork(id,update,{expectedRevision=null,create=false,scope=captureStorageScope()}={}){
  return withStorageTransaction(scope,'works','readwrite',({store,guard,setResult})=>{
    const r=store.get(id);
    r.onsuccess=guard(()=>{
        const old=r.result;
        if(create&&old)fail('WORK_EXISTS','作品已存在，不允许静默覆盖。');
        if(!create&&!old)fail('WORK_NOT_FOUND','本地作品不存在。');
        if(expectedRevision!==null&&old?.revision!==expectedRevision)fail('SOURCE_VERSION_CONFLICT','另一个标签页已修改作品；本次未写入，请保留输入并刷新。');
        const next=update(copy(old));
        assertStorageScope(scope);
        if(next?.then)fail('ASYNC_TRANSACTION_FORBIDDEN','原子事务内不允许异步操作。');
        next.revision=(old?.revision||0)+1;next.updated_at=now();
        if(next.id!==id)fail('WORK_ID_MISMATCH','作品标识不一致。');
        store.put(next);setResult(copy(next));
    });
  });
}
export function blankWorkRecord(title){
  title=String(title||'').trim();if(!title||title.length>160)fail('TITLE_REQUIRED','作品名需为 1–160 字。');
  return {id:uid('work'),title,current_version_id:null,created_at:now(),versions:[],tasks:[],validation_runs:[],
    memories:{},annotations:[],story_plan:{},adoption_history:[],drafts:{},operation_state:null,edit_draft:null};
}
export function newWork(title,{scope=captureStorageScope()}={}){
  const work=blankWorkRecord(title);
  return changeWork(work.id,()=>work,{create:true,scope});
}
export async function meta(id,value,scope=captureStorageScope()){
  return withStorageTransaction(scope,'meta',value===undefined?'readonly':'readwrite',({store,guard,setResult})=>{
    const r=value===undefined?store.get(id):store.put({id,value});r.onsuccess=guard(()=>setResult(value===undefined?r.result?.value:value));
  });
}
