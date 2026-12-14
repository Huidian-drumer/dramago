import {createHash} from 'node:crypto';

const CATEGORIES=new Set(['problem','content','suggestion','other']);
const FIELDS=new Set(['category','message','reply_email','request_id']);
const CONTROL_ERRORS=new Map([['FEEDBACK_RATE_LIMITED',429],['FEEDBACK_IDEMPOTENCY_CONFLICT',409],['FEEDBACK_INVALID',400],['AUTH_REQUIRED',401],['AUTH_INVALID',401]]);
export function feedbackError(code,status=400,deliveryOutcome){
  return Object.assign(new Error(code),{code,status,...(deliveryOutcome?{deliveryOutcome}:{})});
}
export function normalizeFeedback(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!FIELDS.has(key)))throw feedbackError('FEEDBACK_INVALID');
  if(!CATEGORIES.has(body.category)||typeof body.request_id!=='string'||!/^[A-Za-z0-9_-]{8,100}$/u.test(body.request_id)||typeof body.message!=='string')throw feedbackError('FEEDBACK_INVALID');
  const message=body.message.replace(/\r\n?/gu,'\n').trim();
  if(!message||message.length>2000||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(message)||(message.isWellFormed&&!message.isWellFormed()))throw feedbackError('FEEDBACK_INVALID');
  if(/\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer[ \t]+[A-Za-z0-9_.~-]{12,}|(?:api[_ -]?key|access[_ -]?token|password|authorization)[ \t]*[:=][ \t]*\S{8,})/iu.test(message)||/(?:授权码|密码|密钥)[ \t]*[:：=][ \t]*\S{8,}/u.test(message))throw feedbackError('FEEDBACK_SECRET_DETECTED');
  if(body.reply_email!==undefined&&typeof body.reply_email!=='string')throw feedbackError('FEEDBACK_INVALID');
  const reply_email=(body.reply_email||'').trim();
  if(reply_email&&(reply_email.length>254||!/^[^\s@<>,;:"()\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/u.test(reply_email)))throw feedbackError('FEEDBACK_INVALID');
  return{category:body.category,message,reply_email,request_id:body.request_id};
}

export function createFeedbackService({mailer=null,maxInFlight=2}={}){
  const available=mailer?.available===true&&typeof mailer.send==='function';
  const active=new Map();
  if(!Number.isSafeInteger(maxInFlight)||maxInFlight<1||maxInFlight>8)throw feedbackError('FEEDBACK_CONFIGURATION_INVALID',500);
  async function execute({body,identity,cloudInvoke}={}){
    if(!available)throw feedbackError('FEEDBACK_UNAVAILABLE',503);
    if(typeof identity?.sub!=='string'||!identity.sub||identity.sub.length>2048)throw feedbackError('AUTH_REQUIRED',401);
    const value=normalizeFeedback(body);
    if(typeof cloudInvoke!=='function')throw feedbackError('FEEDBACK_CONTROL_UNAVAILABLE',503);
    const message_hash=createHash('sha256').update(JSON.stringify({category:value.category,message:value.message,reply_email:value.reply_email})).digest('hex');
    const slot=JSON.stringify([identity.sub,value.request_id]),prior=active.get(slot);
    if(prior)throw feedbackError(prior===message_hash?'FEEDBACK_PENDING':'FEEDBACK_IDEMPOTENCY_CONFLICT',409);
    if(active.size>=maxInFlight)throw feedbackError('FEEDBACK_BUSY',429);
    active.set(slot,message_hash);
    try{
      let reservation;
      try{reservation=await cloudInvoke({action:'feedback_reserve',request_id:value.request_id,message_hash});}
      catch(error){throw feedbackError(CONTROL_ERRORS.has(error?.code)?error.code:'FEEDBACK_CONTROL_UNAVAILABLE',CONTROL_ERRORS.get(error?.code)||503);}
      if(reservation?.ok!==true||!/^FB-[A-F0-9]{18}$/u.test(reservation.reference_id||'')||typeof reservation.can_send!=='boolean')throw feedbackError('FEEDBACK_CONTROL_UNAVAILABLE',503);
      const receipt={ok:true,status:'accepted',request_id:value.request_id,reference_id:reservation.reference_id};
      if(!reservation.can_send){
        if(reservation.status==='sent')return{...receipt,deduplicated:true};
        if(reservation.status==='reserved')throw feedbackError('FEEDBACK_PENDING',409);
        if(reservation.status==='failed')throw feedbackError('FEEDBACK_DELIVERY_FAILED',502);
        throw feedbackError('FEEDBACK_OUTCOME_UNKNOWN',409);
      }
      if(reservation.status!=='reserved')throw feedbackError('FEEDBACK_CONTROL_UNAVAILABLE',503);
      try{await mailer.send(value,{reference_id:reservation.reference_id});}
      catch(error){
        const failed=error?.code==='FEEDBACK_DELIVERY_FAILED'&&error.deliveryOutcome==='failed';
        try{await cloudInvoke({action:'feedback_finish',request_id:value.request_id,status:failed?'failed':'unknown'});}catch{/* Do not retry an uncertain SMTP submission. */}
        throw feedbackError(failed?'FEEDBACK_DELIVERY_FAILED':'FEEDBACK_OUTCOME_UNKNOWN',failed?502:409);
      }
      let recorded=true;
      try{const result=await cloudInvoke({action:'feedback_finish',request_id:value.request_id,status:'sent'});recorded=result?.ok===true;}catch{recorded=false;}
      return{...receipt,...(!recorded?{receipt_recorded:false}:{})};
    }finally{active.delete(slot);}
  }
  return{available,execute};
}
