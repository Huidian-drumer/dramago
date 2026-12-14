const encoder=new TextEncoder(),decoder=new TextDecoder();
const aesKeyCache=new Map();
export const b64url=bytes=>{let binary='';for(const b of bytes)binary+=String.fromCharCode(b);return btoa(binary).replace(/\+/gu,'-').replace(/\//gu,'_').replace(/=+$/gu,'');};
export const fromB64url=value=>{const normalized=String(value||'').replace(/-/gu,'+').replace(/_/gu,'/');const padded=normalized+'='.repeat((4-normalized.length%4)%4);const binary=atob(padded),out=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)out[i]=binary.charCodeAt(i);return out;};
export const randomToken=(bytes=32)=>b64url(crypto.getRandomValues(new Uint8Array(bytes)));
export async function sha256Hex(value){const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(String(value)));return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join('');}
export async function pkceChallenge(verifier){return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(verifier))));}
async function aesKey(secret){
  const value=String(secret||'');
  if(aesKeyCache.has(value))return aesKeyCache.get(value);
  const raw=fromB64url(value);
  if(raw.byteLength!==32)throw Object.assign(new Error('SESSION_ENCRYPTION_KEY must be 32 bytes in base64url form.'),{code:'SESSION_KEY_INVALID',status:503});
  const pending=crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
  aesKeyCache.set(value,pending);
  try{return await pending;}catch(error){aesKeyCache.delete(value);throw error;}
}
export async function encryptJson(value,secret){const iv=crypto.getRandomValues(new Uint8Array(12)),plain=encoder.encode(JSON.stringify(value)),cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},await aesKey(secret),plain);return `${b64url(iv)}.${b64url(new Uint8Array(cipher))}`;}
export async function decryptJson(value,secret){const [iv,cipher]=String(value||'').split('.');if(!iv||!cipher)throw Object.assign(new Error('Encrypted session payload is invalid.'),{code:'SESSION_INVALID',status:401});try{const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:fromB64url(iv)},await aesKey(secret),fromB64url(cipher));return JSON.parse(decoder.decode(plain));}catch{throw Object.assign(new Error('Encrypted session payload could not be verified.'),{code:'SESSION_INVALID',status:401});}}
export function parseCookies(header=''){return Object.fromEntries(String(header).split(';').map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf('=');return i<0?[x,'']:[x.slice(0,i),decodeURIComponent(x.slice(i+1))];}));}
export function isLoopback(url){return ['127.0.0.1','localhost','::1'].includes(new URL(url).hostname);}
export function cookie(name,value,{maxAge=0,path='/',httpOnly=true,secure=true,sameSite='Lax'}={}){const parts=[`${name}=${encodeURIComponent(value)}`,`Path=${path}`,`Max-Age=${Math.max(0,Math.floor(maxAge))}`,`SameSite=${sameSite}`];if(httpOnly)parts.push('HttpOnly');if(secure)parts.push('Secure');return parts.join('; ');}
