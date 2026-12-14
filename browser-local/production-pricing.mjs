// Public consumer credits for a single text-to-video output, with no uploaded video,
// voice clone, 4K or paid add-ons. Developer API resource units are a different currency.
const base = 'https://kling.ai/quickstart/';
const verifiedOn = '2026-12-02';
const three = { '720p': { on:9, off:6 }, '1080p': { on:12, off:8 } };
const models = [
  {id:'kling-video-v3_0_omni',label:'可灵 3.0 Omni',guide:'klingai-video-3-omni-model-user-guide',rates:three},
  {id:'kling-video-v3_0',label:'可灵 3.0',guide:'klingai-video-3-model-user-guide',rates:three},
  {id:'kling-video-v2_6',label:'可灵 2.6',guide:'klingai-video-26-audio-user-guide',durations:[5,10],rates:{'720p':{off:3},'1080p':{on:10,off:5}}},
  {id:'kling-video-o1',label:'可灵 O1',guide:'klingai-video-o1-user-guide',durations:[5,10],rates:{'720p':{off:6},'1080p':{off:8}}},
  {id:'kling-video-v2_5',label:'可灵 2.5 Turbo',source:'https://klingai.com/app',durations:[5,10],rates:{'720p':{off:3},'1080p':{off:5}}},
  {id:'kling-video-v3_0_turbo',label:'可灵 3.0 Turbo',source:'https://klingai.com/app',rates:{'720p':{on:8},'1080p':{on:10}}},
  {id:'kling-video-v4_0',label:'可灵 4.0',source:'https://klingai.com/app',maxSeconds:30,rates:{'720p':{on:10},'1080p':{on:15}}},
  {id:'kling-video-v4_0_flash',label:'可灵 4.0 Flash',source:'https://klingai.com/app',maxSeconds:20,rates:{'720p':{on:6}}},
];
const priceSource=item=>item?.source||(item?.guide?base+item.guide:null);
export function maxShotSeconds(modelId){
  const item=models.find(m=>m.id===modelId);
  return item?.maxSeconds??(item?.durations?Math.max(...item.durations):15);
}
export const productionModels = Object.freeze(models.map(item =>
  Object.freeze({id:item.id,label:item.label,source:priceSource(item),verifiedOn})));

export function quoteProduction({model,resolution='720p',audio=true,durations}={}) {
  const item=models.find(m=>m.id===model);
  const result={known:false,credits:null,unit:'灵感值',perSecond:null,source:priceSource(item),verifiedOn};
  if(!item || !Object.keys(item.rates).length)return {...result,reason:'这款模型的灵感值费率待核实'};
  if(typeof audio!=='boolean'||!['720p','1080p'].includes(resolution))return {...result,reason:'该设置尚无可用费率'};
  const rate=item.rates[resolution]?.[audio?'on':'off'];
  if(!Number.isFinite(rate))return {...result,reason:'该清晰度与声音组合尚无可用费率'};
  if(!Array.isArray(durations)||!durations.length||durations.length>200 ||
    !durations.every(s=>Number.isSafeInteger(s)&&(item.durations?item.durations.includes(s):s>=3&&s<=maxShotSeconds(model))))
    return {...result,reason:item.durations?'已有公开估价的单镜时长为 '+item.durations.join(' 或 ')+' 秒':'每镜需为 3 至 '+maxShotSeconds(model)+' 秒整数'};
  return {...result,known:true,perSecond:rate,credits:rate*durations.reduce((sum,s)=>sum+s,0)};
}
