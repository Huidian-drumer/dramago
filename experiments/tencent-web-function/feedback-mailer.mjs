import {accessSync,constants,lstatSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {createTransport} from '../../vendor/nodemailer-10.5.0/dist/esm/nodemailer.js';
import {normalizeFeedback,feedbackError} from './feedback-service.mjs';

export const SMTP_CREDENTIAL_FILE='/run/credentials/dramago-preview.service/feedback-smtp-pass';
const CATEGORY_LABELS=Object.freeze({problem:'使用问题',content:'内容意见',suggestion:'改进建议',other:'其他反馈'});
export function safeCredentialMetadata(s,effectiveUid=process.geteuid?.()){
  // systemd uses 0440 for its read-only ACL mask; access(2) checks the service's
  // actual ACL access. Neither group write nor any other-user/special bit is allowed.
  return s.isFile()&&!s.isSymbolicLink()&&[0o400,0o440,0o600].includes(s.mode&0o7777)
    &&(s.uid===0||(Number.isInteger(effectiveUid)&&effectiveUid>=0&&s.uid===effectiveUid))
    &&Number.isSafeInteger(s.size)&&s.size>=8&&s.size<=1024;
}
export function createCredentialAccess({statFile=lstatSync,checkAccess=accessSync,openFile=open,effectiveUid=()=>process.geteuid?.()}={}){
  function preflight(file){
    if(file!==SMTP_CREDENTIAL_FILE)return null;
    try{const s=statFile(file);if(!safeCredentialMetadata(s,effectiveUid()))return null;checkAccess(file,constants.R_OK);return s;}catch{return null;}
  }
  function credentialReady(file){return preflight(file)!==null;}
  async function loadCredential(file){
    const before=preflight(file);
    if(!before)throw feedbackError('FEEDBACK_UNAVAILABLE',503);
    const descriptor=await openFile(file,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    try{
      const s=await descriptor.stat();
      if(!safeCredentialMetadata(s,effectiveUid())||s.dev!==before.dev||s.ino!==before.ino)throw feedbackError('FEEDBACK_UNAVAILABLE',503);
      const value=(await descriptor.readFile({encoding:'utf8'})).trim();
      if(value.length<8||value.length>1000||!/^[\x21-\x7e]+$/u.test(value))throw feedbackError('FEEDBACK_UNAVAILABLE',503);
      return value;
    }finally{await descriptor.close();}
  }
  return{credentialReady,loadCredential};
}
const {credentialReady,loadCredential}=createCredentialAccess();
function definiteFailure(error){
  if(['EAUTH','EENVELOPE','EDNS','ENOTFOUND','ECONNREFUSED'].includes(error?.code))return true;
  return Number.isInteger(error?.responseCode)&&error.responseCode>=400&&error.responseCode<600;
}
export function createFeedbackMailer({env={},credentialReady:ready=credentialReady,loadCredential:read=loadCredential,transportFactory=createTransport,timeoutMs=25_000}={}){
  const account=env.DRAMAGO_FEEDBACK_SMTP_USER;
  const user=typeof account==='string'?account.toLowerCase():'';
  const validUser=/^[a-z0-9][a-z0-9._-]{0,63}@qq\.com$/u.test(user);
  const file=env.DRAMAGO_FEEDBACK_SMTP_SECRET_FILE;
  const available=env.DRAMAGO_FEEDBACK_ENABLED==='approved'&&validUser&&file===SMTP_CREDENTIAL_FILE&&ready(file)===true;
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30_000)throw feedbackError('FEEDBACK_CONFIGURATION_INVALID',500);
  async function send(body,{reference_id}={}){
    if(!available)throw feedbackError('FEEDBACK_UNAVAILABLE',503,'failed');
    const value=normalizeFeedback(body);
    if(reference_id!==undefined&&!/^FB-[A-F0-9]{18}$/u.test(reference_id))throw feedbackError('FEEDBACK_INVALID',400,'failed');
    let transporter=null,timer=null,password=null;
    const controller=new AbortController();
    try{
      try{password=await read(file);}catch{throw feedbackError('FEEDBACK_DELIVERY_FAILED',502,'failed');}
      transporter=transportFactory({host:'smtp.qq.com',port:465,secure:true,auth:{user,pass:password},
        tls:{rejectUnauthorized:true,minVersion:'TLSv1.2',servername:'smtp.qq.com'},
        pool:false,connectionTimeout:10_000,greetingTimeout:10_000,socketTimeout:20_000,
        logger:false,debug:false,disableFileAccess:true,disableUrlAccess:true,maxRecipients:1});
      password=null;
      timer=setTimeout(()=>controller.abort(),timeoutMs);
      const result=await transporter.sendMail({
        from:{name:'DramaGo 意见反馈',address:user},to:user,
        ...(value.reply_email?{replyTo:value.reply_email}:{}),
        subject:`[DramaGo 意见反馈] ${CATEGORY_LABELS[value.category]}`,
        messageId:`<feedback.${value.request_id}@dramago.cc>`,
        text:`反馈参考号：${reference_id||value.request_id}\n提交编号：${value.request_id}\n类别：${CATEGORY_LABELS[value.category]}\n\n${value.message}\n`,
        disableFileAccess:true,disableUrlAccess:true,maxRecipients:1,signal:controller.signal
      });
      const matchesUser=item=>typeof item==='string'&&item.toLowerCase()===user;
      if(!Array.isArray(result?.accepted)||!result.accepted.some(matchesUser)){
        if(Array.isArray(result?.rejected)&&result.rejected.some(matchesUser))throw feedbackError('FEEDBACK_DELIVERY_FAILED',502,'failed');
        throw feedbackError('FEEDBACK_OUTCOME_UNKNOWN',409,'unknown');
      }
      return{accepted:true};
    }catch(error){
      if(error?.code==='FEEDBACK_DELIVERY_FAILED'&&error.deliveryOutcome==='failed')throw error;
      if(definiteFailure(error))throw feedbackError('FEEDBACK_DELIVERY_FAILED',502,'failed');
      throw feedbackError('FEEDBACK_OUTCOME_UNKNOWN',409,'unknown');
    }finally{
      if(timer)clearTimeout(timer);password=null;
      try{transporter?.close?.();}catch{/* Transport errors must not disclose the envelope or authorization. */}
    }
  }
  return{available,send};
}
