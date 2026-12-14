import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {rm,stat} from 'node:fs/promises';
import path from 'node:path';
import {saveProviderClip,deliverEpisode,checkDelivery} from './production-jobs-media.mjs';
import {maxShotSeconds} from '../../browser-local/production-pricing.mjs';

const require=createRequire(import.meta.url);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const check=(ok,code,status)=>{if(!ok)fail(code,status);};
const goodId=v=>typeof v==='string'&&/^[\w.-]{1,100}$/.test(v);
const safeKey=v=>typeof v==='string'&&/^[\w:.-]{1,180}$/.test(v);
const txt=(s,n)=>typeof s==='string'&&s.length<=n&&s.trim().length>0;
const validBinding=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const success=new Set(['completed','partial_completed','success','succeed','succeeded']);
const failed=new Set(['failed','failure','fail','canceled','cancelled']);
// Only errors raised by the adapter before its generation tool is invoked belong here.
const rejectedBeforeGeneration=new Set([
  'KLING_ACCOUNT_CHANGED','KLING_ACCOUNT_BINDING_REQUIRED','KLING_REQUEST_INVALID','KLING_LOCAL_READ_ONLY',
  'KLING_UNAVAILABLE','KLING_NOT_CONNECTED','KLING_CLI_HOME_NOT_PRIVATE','KLING_CLI_SHARED_CREDENTIALS_DETECTED',
  'KLING_REFERENCE_MODE_UNAVAILABLE','KLING_REFERENCE_INVALID','KLING_REFERENCE_HOST_NOT_ALLOWED',
  'KLING_REFERENCE_TICKET_INVALID','KLING_REFERENCE_UPLOAD_FAILED',
]);
// cost_final=0 means the last provider report was provisional and the final receipt omitted the charge.
const committedSql=`CASE WHEN status IN ('failed','succeeded') AND actual IS NOT NULL AND cost_final IS NOT 0
  THEN actual ELSE MAX(estimate,COALESCE(actual,0)) END`;
const committedSum=`COALESCE(SUM(${committedSql}),0)`;
const assetPublic=({path:_path,jobId:_jobId,...rest})=>rest;
const creditsKnown=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const nativeAudioModels=new Set(['kling-video-v4_0','kling-video-v4_0_flash','kling-video-v3_0_turbo']);
function supportedSeconds(model,seconds){
  if(!Number.isSafeInteger(seconds))return false;
  if(['kling-video-o1','kling-video-v2_6','kling-video-v2_5'].includes(model))return seconds===5||seconds===10;
  return seconds>=3&&seconds<=maxShotSeconds(model);
}

function snapshot(body){
  const {title,source,shots}=body;
  check(txt(title,160)&&txt(source?.text,200000)&&Array.isArray(shots)&&shots.length>0&&shots.length<=80,'PRODUCTION_PROJECT_INVALID');
  const cleanSource={text:source.text};
  for(const key of ['versionId','workId','boardRevision','sourceHash']){
    if(source[key]!=null){check((typeof source[key]==='string'&&source[key].length<=200)||Number.isSafeInteger(source[key]),'PRODUCTION_SOURCE_INVALID');cleanSource[key]=source[key];}
  }
  const ids=new Set();
  const board=shots.map(s=>{
    check(s&&goodId(s.id)&&!ids.has(s.id)&&txt(s.prompt,10000)&&goodId(s.model)&&
      supportedSeconds(s.model,s.duration),'PRODUCTION_SHOT_INVALID');
    ids.add(s.id);
    const resolution=s.resolution??'720p',audio=s.audio??true;
    check(['720p','1080p'].includes(resolution)&&typeof audio==='boolean','PRODUCTION_SHOT_INVALID');
    return {id:s.id,prompt:s.prompt,duration:s.duration,model:s.model,resolution,audio};
  });
  const sampleShotId=body.sampleShotId??board[0].id;
  check(ids.has(sampleShotId),'PRODUCTION_SAMPLE_INVALID');
  const referenceIds=body.referenceIds??[],productionNotes=body.productionNotes??'';
  check(Array.isArray(referenceIds)&&referenceIds.length<=4&&referenceIds.every(goodId)&&
    new Set(referenceIds).size===referenceIds.length,'PRODUCTION_REFERENCES_INVALID');
  check(typeof productionNotes==='string'&&productionNotes.length<=3000,'PRODUCTION_NOTES_INVALID');
  for(const shot of board)check(!shot.prompt.trimStart().startsWith('-')&&
    (!productionNotes.trim()||shot.prompt.length+productionNotes.length+16<=10000),'PRODUCTION_SHOT_INVALID');
  return {title,source:cleanSource,shots:board,sampleShotId,referenceIds,productionNotes};
}

function providerArgs(shot,capabilities,referenceCount=0,notes=''){
  const list=referenceCount?capabilities?.referenceModels:capabilities?.models;
  const model=list?.find(m=>m.model===shot.model||m.alias===shot.model);
  if(referenceCount)check(shot.model==='kling-video-v3_0_omni'&&model?.maxReferenceImages>=referenceCount,
    'KLING_REFERENCE_MODE_UNAVAILABLE',409);
  check(model&&Array.isArray(model.arguments),'KLING_MODEL_UNAVAILABLE',409);
  const result={};
  const nativeAudio=nativeAudioModels.has(shot.model);
  if(nativeAudio)check(shot.audio===true,'KLING_SETTING_UNAVAILABLE',409);
  const settings=[
    [['duration'],shot.duration],[['resolution'],shot.resolution],
    [['aspectRatio','aspect_ratio'],'9:16'],[['enableAudio','enable_audio'],shot.audio],
  ];
  if(['kling-video-v4_0','kling-video-v4_0_flash'].includes(shot.model)&&model.arguments.some(a=>a.name==='hdr')){
    settings.push([['hdr'],'none']);
  }
  const count=model.arguments.find(a=>a.name==='imageCount'||a.name==='image_count');
  if(count?.default!=null)check(String(count.default)==='1','KLING_SETTING_UNAVAILABLE',409);
  for(const [aliases,value] of settings){
    const arg=model.arguments.find(x=>aliases.includes(x.name));
    if(!arg&&aliases.includes('enable_audio')&&value===nativeAudio)continue;
    check(arg,'KLING_SETTING_UNAVAILABLE',409);
    const vals=arg.allowedValues;
    check(!Array.isArray(vals)||!vals.length||vals.some(v=>String(v)===String(value)),'KLING_SETTING_UNAVAILABLE',409);
    result[arg.name]=String(value);
  }
  return {model:shot.model,prompt:notes.trim()?shot.prompt+'\n\n全片制作要求：'+notes.trim():shot.prompt,arguments:result};
}

export function createProductionJobs({directory,provider,quote,ffmpeg,mediaHosts=[],fetchImpl=globalThis.fetch,
                                       now=Date.now,pollMs=15000,preflight=checkDelivery,references}={}){
  let db;
  const hosts=(Array.isArray(mediaHosts)?mediaHosts:[]).map(h=>String(h).toLowerCase());
  async function resolveReferences(owner,ids){
    if(!ids?.length)return [];
    check(references&&typeof references.resolve==='function','PRODUCTION_REFERENCES_UNAVAILABLE',503);
    return Promise.all(ids.map(async id=>{
      const file=await references.resolve(owner,id);
      check(file?.id===id&&typeof file.name==='string'&&typeof file.path==='string'&&path.isAbsolute(file.path)&&
        ['image/png','image/jpeg'].includes(file.contentType),'PRODUCTION_REFERENCE_NOT_FOUND',404);
      return {id:file.id,name:file.name,path:file.path,contentType:file.contentType,size:file.size};
    }));
  }
  function openDb(){
    if(db)return db;
    check(directory&&path.isAbsolute(directory)&&provider&&typeof quote==='function','PRODUCTION_DISABLED',503);
    let DatabaseSync;
    try{({DatabaseSync}=require('node:sqlite'));}catch{fail('PRODUCTION_SQLITE_UNAVAILABLE',503);}
    mkdirSync(directory,{recursive:true,mode:0o700});mkdirSync(path.join(directory,'assets'),{recursive:true,mode:0o700});
    const handle=new DatabaseSync(path.join(directory,'production.sqlite'));
    try{handle.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY,owner TEXT NOT NULL,body TEXT NOT NULL,
        episode INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,final_key TEXT,final_until INTEGER DEFAULT 0,
        final_error TEXT);
      CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner,created);
      CREATE TABLE IF NOT EXISTS requests(owner TEXT NOT NULL,request TEXT NOT NULL,hash TEXT NOT NULL,project TEXT NOT NULL,
        PRIMARY KEY(owner,request));
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,project TEXT NOT NULL,owner TEXT NOT NULL,shot TEXT NOT NULL,
        intent TEXT NOT NULL,status TEXT NOT NULL,estimate REAL NOT NULL,actual REAL,providerId TEXT,
        next INTEGER NOT NULL,err TEXT,args TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status,next);
      CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner,status);
      CREATE INDEX IF NOT EXISTS jobs_project ON jobs(project);
      CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,project TEXT NOT NULL,job TEXT,kind TEXT NOT NULL,info TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS assets_project ON assets(project);`);}
    catch(e){handle.close();throw e;}
    // Older jobs without a recorded provider identity cannot safely be charged or polled against a newly linked account.
    try{
      handle.exec('BEGIN IMMEDIATE');
      const columns=new Set(handle.prepare('PRAGMA table_info(jobs)').all().map(c=>c.name));
      for(const [name,type] of [['binding','TEXT'],['approval','TEXT'],['cap','REAL'],['project_cap','REAL'],['settled','INTEGER'],['cost_final','INTEGER']]){
        if(!columns.has(name))handle.exec('ALTER TABLE jobs ADD COLUMN '+name+' '+type);
      }
      handle.exec('COMMIT');
    }catch(error){try{handle.exec('ROLLBACK');}finally{handle.close();}throw error;}
    db=handle;return db;
  }
  const sql=s=>openDb().prepare(s);
  const transaction=fn=>{
    const d=openDb();d.exec('BEGIN IMMEDIATE');try{const value=fn();d.exec('COMMIT');return value;}
    catch(e){d.exec('ROLLBACK');throw e;}
  };
  function projectRow(owner,id){
    const row=sql('SELECT * FROM projects WHERE owner=? AND id=?').get(owner,id??'');
    check(row,'PRODUCTION_NOT_FOUND',404);return row;
  }
  const jobsFor=id=>sql(`SELECT *,${committedSql} AS committed FROM jobs WHERE project=? ORDER BY rowid`).all(id);
  const assetsFor=id=>sql('SELECT info FROM assets WHERE project=? ORDER BY rowid').all(id).map(a=>JSON.parse(a.info));
  function details(row,summary=false){
    const p=JSON.parse(row.body), jobs=jobsFor(row.id),assets=assetsFor(row.id);
    const shots=p.shots.map(s=>{
      const job=jobs.findLast(j=>j.shot===s.id);
      const asset=assets.findLast(a=>a.kind==='clip'&&a.shotId===s.id);
      return {...s,status:job?.status??'idle',assetId:asset?.id??null,error:job?.err??null};
    });
    const sample=shots.find(s=>s.id===p.sampleShotId);
    let status='draft';
    if(shots.some(s=>['failed','unknown'].includes(s.status)||s.error==='KLING_ORIGINAL_ACCOUNT_REQUIRED')||row.final_error)
      status='attention';
    else if(row.episode){
      status=shots.every(s=>s.status==='succeeded')&&row.final_key&&row.final_until===0?(row.final_error?'attention':'complete'):'episode_running';
    }else if(sample.status==='succeeded')status='sample_review';
    else if(sample.status!=='idle')status='sample_running';
    const source={...p.source};if(summary)delete source.text;
    return {id:row.id,title:p.title,createdAt:row.created,source,status,referenceIds:p.referenceIds??[],references:p.references??[],productionNotes:p.productionNotes??'',sample:{shotId:sample.id,status:sample.status,assetId:sample.assetId},
      ...(summary?{}:{shots,assets:assets.filter(a=>a.kind==='clip'?shots.some(s=>s.assetId===a.id):
        row.final_key&&row.final_until===0&&(a.kind!=='episode'||!row.final_error)&&a===assets.findLast(item=>item.kind===a.kind)).map(assetPublic)}),episodeApproved:Boolean(row.episode),
      creditsAuthorized:jobs.reduce((n,j)=>n+j.estimate,0),
      creditsCommitted:jobs.reduce((n,j)=>n+j.committed,0),
      creditsConsumed:jobs.every(j=>creditsKnown(j.actual)&&j.cost_final!==0)?jobs.reduce((n,j)=>n+j.actual,0):null,
      error:row.final_error??null};
  }
  function existing(owner,request,digest){
    check(safeKey(request),'PRODUCTION_REQUEST_ID_REQUIRED');
    const r=sql('SELECT * FROM requests WHERE owner=? AND request=?').get(owner,request);
    if(r)check(r.hash===digest,'PRODUCTION_REQUEST_CONFLICT',409);
    return r?.project;
  }
  function selection(row,kind,shotId){
    const p=details(row),sample=p.shots.find(s=>s.id===p.sample.shotId);
    if(kind==='sample'){
      check(!row.episode&&sample.status==='idle','PRODUCTION_SAMPLE_ALREADY_REQUESTED',409);
      return [sample];
    }
    if(kind==='episode'){
      check(!row.episode&&sample.status==='succeeded','PRODUCTION_SAMPLE_APPROVAL_REQUIRED',409);
      return p.shots.filter(s=>s.id!==sample.id);
    }
    if(kind==='redo'){
      const shot=p.shots.find(s=>s.id===shotId);
      check(shot&&(row.episode||shot.id===sample.id)&&['succeeded','failed'].includes(shot.status),
        'PRODUCTION_REDO_NOT_AVAILABLE',409);
      return [shot];
    }
    fail('PRODUCTION_ACTION_INVALID');
  }
  function estimate(shots){
    const items=shots.map(s=>({...quote({model:s.model,resolution:s.resolution,audio:s.audio,durations:[s.duration]}),shotId:s.id}));
    const known=items.every(i=>i.known&&creditsKnown(i.credits));
    return {known,credits:known?items.reduce((n,i)=>n+i.credits,0):null,unit:'灵感值',items,reason:items.find(i=>!i.known)?.reason};
  }
  async function execute(owner,action,body={}){
    check(/^[a-f0-9]{64}$/.test(owner),'PRODUCTION_AUTH_REQUIRED',401);
    openDb();
    if(action==='get')return {project:details(projectRow(owner,body.projectId))};
    if(action==='list')return {projects:sql('SELECT * FROM projects WHERE owner=? ORDER BY created DESC,rowid DESC LIMIT 100').all(owner).map(r=>details(r,true))};
    if(action==='create'){
      const snap=snapshot(body),digest=hash(['create',snap]);
      const found=existing(owner,body.requestId,digest);
      if(found)return {project:details(projectRow(owner,found))};
      snap.references=(await resolveReferences(owner,snap.referenceIds)).map(({id,name})=>({id,name}));
      const id=transaction(()=>{
        const prior=existing(owner,body.requestId,digest);if(prior)return prior;
        const key=randomUUID();
        sql('INSERT INTO projects(id,owner,body,created) VALUES(?,?,?,?)').run(key,owner,JSON.stringify(snap),now());
        sql('INSERT INTO requests VALUES(?,?,?,?)').run(owner,body.requestId,digest,key);
        return key;
      });
      return {project:details(projectRow(owner,id))};
    }
    if(action==='quote'){
      const row=projectRow(owner,body.projectId),snapshotData=JSON.parse(row.body);
      const jobs=selection(row,body.kind,body.shotId),price=estimate(jobs);
      if(jobs.length&&snapshotData.referenceIds?.length){
        const caps=await provider.capabilities(owner);
        for(const shot of jobs)providerArgs(shot,caps,snapshotData.referenceIds.length,snapshotData.productionNotes);
      }
      return {quote:price};
    }
    check(['sample','episode','redo'].includes(action)&&body.approved===true&&creditsKnown(body.maxCredits),'PRODUCTION_APPROVAL_REQUIRED');
    const projectBudget=body.projectBudget??null;
    check(projectBudget===null||creditsKnown(projectBudget),'PRODUCTION_BUDGET_INVALID');
    const id=body.projectId,digest=hash([action,id,body.shotId??null,body.maxCredits,true,...(projectBudget===null?[]:[projectBudget])]);
    const old=existing(owner,body.requestId,digest);
    if(old)return {project:details(projectRow(owner,old))};
    const proposed=selection(projectRow(owner,id),action,body.shotId);
    const row=projectRow(owner,id),review=action==='episode'?details(row):null;
    const sampleFile=review?assetsFor(id).find(a=>a.id===review.sample.assetId)?.path:null;
    try{await preflight({directory,ffmpeg,shots:proposed,episode:action==='episode'||Boolean(row.episode),
      sampleFile,sampleShot:review?.shots.find(s=>s.id===review.sample.shotId)});}
    catch(e){fail(['FFMPEG_UNAVAILABLE','PRODUCTION_STORAGE_FULL','PRODUCTION_SAMPLE_MEDIA_INVALID'].includes(e.message)?e.message:'PRODUCTION_STORAGE_UNAVAILABLE',503);}
    const snapshotData=JSON.parse(row.body);
    await resolveReferences(owner,snapshotData.referenceIds);
    let account,capabilities;
    const balanceCheckedFrom=now();
    if(proposed.length){
      // Vendor-operated CDNs are enabled by default. Extra hosts must be configured explicitly.
      [account,capabilities]=await Promise.all([provider.account(owner),provider.capabilities(owner)]);
      check(account?.connected&&account.generationEnabled!==false&&creditsKnown(account.balance)&&validBinding(account.accountBinding),'KLING_BALANCE_UNAVAILABLE',409);
    }
    transaction(()=>{
      if(existing(owner,body.requestId,digest))return;
      const row=projectRow(owner,id),shots=selection(row,action,body.shotId),prices=estimate(shots);
      check(prices.known&&prices.credits<=body.maxCredits,'PRODUCTION_BUDGET_EXCEEDED',409);
      if(projectBudget!==null){
        const used=sql(`SELECT ${committedSum} AS sum FROM jobs WHERE project=?`).get(id).sum;
        check(used+prices.credits<=projectBudget,'PRODUCTION_BUDGET_EXCEEDED',409);
      }
      if(shots.length){
        const reserved=sql(`SELECT ${committedSum} AS sum FROM jobs WHERE owner=?
          AND (binding=? OR binding IS NULL) AND (status IN ('queued','submitting','running','unknown') OR settled>=?)`)
          .get(owner,account.accountBinding,balanceCheckedFrom).sum;
        check(account.balance>=reserved+prices.credits,'KLING_BALANCE_INSUFFICIENT',409);
      }
      for(const [i,shot] of shots.entries()){
        sql('INSERT INTO jobs(id,project,owner,shot,intent,status,estimate,next,args,binding,approval,cap,project_cap) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(randomUUID(),id,owner,shot.id,action,'queued',prices.items[i].credits,now(),JSON.stringify(providerArgs(shot,capabilities,snapshotData.referenceIds?.length,snapshotData.productionNotes)),
            account.accountBinding,body.requestId,body.maxCredits,projectBudget);
      }
      if(action==='episode')sql('UPDATE projects SET episode=1 WHERE id=?').run(id);
      if(row.episode||action==='episode')sql('UPDATE projects SET final_key=NULL,final_error=NULL,final_until=0 WHERE id=?').run(id);
      sql('INSERT INTO requests VALUES(?,?,?,?)').run(owner,body.requestId,digest,id);
    });
    return {project:details(projectRow(owner,id))};
  }
  const safeActual=reply=>creditsKnown(reply?.creditsConsumed)?reply.creditsConsumed:null;
  async function work(){
    const job=transaction(()=>{
      sql("UPDATE jobs SET status='unknown',err='KLING_SUBMISSION_UNCERTAIN' WHERE status='submitting' AND next<=?").run(now());
      sql("UPDATE jobs SET status='failed',actual=0,err='KLING_ORIGINAL_ACCOUNT_REQUIRED' WHERE status='queued' AND binding IS NULL").run();
      sql("UPDATE jobs SET status='unknown',err='KLING_ORIGINAL_ACCOUNT_REQUIRED' WHERE status='running' AND binding IS NULL").run();
      sql(`UPDATE jobs AS q SET status='failed',actual=0,err='PRODUCTION_UNCERTAIN_SIBLING' WHERE q.status='queued'
        AND EXISTS(SELECT 1 FROM jobs a WHERE a.owner=q.owner AND a.approval=q.approval AND a.status='unknown')`).run();
      const j=sql(`SELECT j.* FROM jobs j WHERE j.next<=? AND (j.status='running' OR
        (j.status='queued' AND NOT EXISTS (SELECT 1 FROM jobs a WHERE a.owner=j.owner AND a.approval=j.approval
        AND a.status IN ('submitting','running','unknown')))) ORDER BY j.next,j.rowid LIMIT 1`).get(now());
      if(j)sql('UPDATE jobs SET status=?,next=? WHERE id=?').run(j.status==='queued'?'submitting':'running',now()+180000,j.id);
      return j;
    });
    if(!job)return false;
    if(job.status==='queued'){
      let referenceFiles;
      try{referenceFiles=await resolveReferences(job.owner,JSON.parse(projectRow(job.owner,job.project).body).referenceIds);}
      catch{
        sql("UPDATE jobs SET status='failed',actual=0,err='PRODUCTION_REFERENCE_UNAVAILABLE' WHERE id=? AND status='submitting'").run(job.id);
        return true;
      }
      // Recheck immediately before crossing the paid boundary; account balance and prices can change.
      try{
        const shot=JSON.parse(projectRow(job.owner,job.project).body).shots.find(s=>s.id===job.shot);
        const price=estimate([shot]),account=await provider.account(job.owner);
        if(!account?.connected||account.accountBinding!==job.binding){
          sql("UPDATE jobs SET status='failed',err='KLING_ORIGINAL_ACCOUNT_REQUIRED',actual=0 WHERE id=? AND status='submitting'").run(job.id);
          return true;
        }
        const authorized=sql(`SELECT ${committedSum} AS sum
          FROM jobs WHERE owner=? AND approval=?`).get(job.owner,job.approval).sum;
        const projectExposure=job.project_cap===null?0:
          sql(`SELECT ${committedSum} AS sum FROM jobs WHERE project=?`).get(job.project).sum;
        if(!price.known||price.credits>job.estimate||authorized>job.cap||
          (job.project_cap!==null&&projectExposure>job.project_cap)||account.generationEnabled===false||
          !creditsKnown(account.balance)||account.balance<price.credits){
          sql("UPDATE jobs SET status='failed',err='PRODUCTION_PREFLIGHT_CHANGED',actual=0 WHERE id=? AND status='submitting'").run(job.id);
          return true;
        }
      }catch{
        sql("UPDATE jobs SET status='queued',next=?,err='PRODUCTION_PREFLIGHT_RETRY' WHERE id=? AND status='submitting'").run(now()+30000,job.id);
        return true;
      }
      try{
        const body=JSON.parse(job.args);
        if(referenceFiles.length)body.referenceFiles=referenceFiles;
        const reply=await provider.submit(job.owner,body,job.binding);
        check(typeof reply?.generationId==='string'&&reply.generationId.length>0&&reply.generationId.length<=1000,'KLING_SUBMISSION_UNCERTAIN');
        sql("UPDATE jobs SET status='running',err=NULL,providerId=?,actual=?,next=? WHERE id=? AND status IN ('submitting','unknown')")
          .run(reply.generationId,safeActual(reply),now()+pollMs,job.id);
      }catch(error){
        if(rejectedBeforeGeneration.has(error.code)){
          const reason=['KLING_ACCOUNT_CHANGED','KLING_ACCOUNT_BINDING_REQUIRED'].includes(error.code)?'KLING_ORIGINAL_ACCOUNT_REQUIRED':error.code;
          sql("UPDATE jobs SET status='failed',actual=0,cost_final=1,settled=?,err=? WHERE id=? AND status IN ('submitting','unknown')")
            .run(now(),reason,job.id);
        }else sql("UPDATE jobs SET status='unknown',err='KLING_SUBMISSION_UNCERTAIN' WHERE id=? AND status='submitting'").run(job.id);
      }
    }else{
      let code='KLING_QUERY_RETRY_PENDING';
      try{
        const account=await provider.account(job.owner);
        if(!account?.connected||account.accountBinding!==job.binding){
          sql("UPDATE jobs SET next=?,err='KLING_ORIGINAL_ACCOUNT_REQUIRED' WHERE id=? AND status='running'").run(now()+30000,job.id);
          return true;
        }
        const reply=await provider.query(job.owner,job.providerId,job.binding);
        const state=String(reply.status??'').toLowerCase(),charge=safeActual(reply);
        if(failed.has(state)){
          sql("UPDATE jobs SET status='failed',settled=?,actual=COALESCE(?,actual),cost_final=?,err='KLING_GENERATION_FAILED' WHERE id=? AND status='running'")
            .run(now(),charge,charge===null?0:1,job.id);
        }else if(success.has(state)&&reply.outputUrl){
          const assetId=randomUUID(),file=path.join(directory,'assets',assetId+'.mp4');
          code='PRODUCTION_MEDIA_RETRY_PENDING';
          const size=await saveProviderClip({url:reply.outputUrl,file,hosts,fetchImpl});
          const asset={id:assetId,kind:'clip',filename:job.shot+'.mp4',contentType:'video/mp4',size,path:file,shotId:job.shot};
          const saved=transaction(()=>{
            if(!sql("UPDATE jobs SET status='succeeded',settled=?,actual=COALESCE(?,actual),cost_final=?,err=NULL WHERE id=? AND status='running'")
              .run(now(),charge,charge===null?0:1,job.id).changes)return false;
            sql('INSERT INTO assets VALUES(?,?,?,?,?)').run(assetId,job.project,job.id,'clip',JSON.stringify(asset));return true;
          });
          if(!saved)await rm(file,{force:true});
        }else{
          sql("UPDATE jobs SET next=?,actual=COALESCE(?,actual),err=NULL WHERE id=? AND status='running'").run(now()+pollMs,safeActual(reply),job.id);
        }
      }catch(error){
        if(error.message==='MEDIA_HOST_NOT_ALLOWED'&&error.host)code='PRODUCTION_MEDIA_HOST_NOT_ALLOWED:'+error.host;
        sql("UPDATE jobs SET next=?,err=? WHERE id=? AND status='running'").run(now()+Math.max(pollMs,2000),code,job.id);
      }
    }
    return true;
  }
  async function finish(){
    const task=transaction(()=>{
      const rows=sql('SELECT * FROM projects WHERE episode=1 AND (final_key IS NULL OR (final_until>0 AND final_until<=?))').all(now());
      for(const row of rows){
        const p=details(row);if(!p.shots.every(s=>s.status==='succeeded'))continue;
        const locations=new Map(assetsFor(row.id).map(a=>[a.id,a.path]));
        const shots=p.shots.map(({status,assetId,error,...shot})=>({shot,file:locations.get(assetId)}));
        const key=randomUUID();
        sql('UPDATE projects SET final_key=?,final_until=? WHERE id=?').run(key,now()+7200000,row.id);
        return {row,p,shots,key};
      }
    });
    if(!task)return false;
    const {row,p,shots,key}=task;
    try{
      const referenceFiles=await resolveReferences(row.owner,p.referenceIds);
      const {assets,episodeError}=await deliverEpisode({directory:path.join(directory,'assets'),project:p,shots,ffmpeg,referenceFiles});
      const saved=transaction(()=>{
        if(!sql('UPDATE projects SET final_until=0,final_error=? WHERE id=? AND final_key=?').run(episodeError??null,row.id,key).changes)return false;
        for(const a of assets)sql('INSERT INTO assets VALUES(?,?,?,?,?)').run(a.id,row.id,null,a.kind,JSON.stringify(a));return true;
      });
      if(!saved)for(const a of assets)await rm(a.path,{force:true});
    }catch{sql("UPDATE projects SET final_error='PRODUCTION_EXPORT_FAILED',final_until=? WHERE id=? AND final_key=?").run(now()+60000,row.id,key);}
    return true;
  }
  let ticking;
  function tick(){
    if(ticking)return ticking;
    ticking=(async()=>{openDb();for(let i=0;i<8&&await work();i++){}await finish();})().finally(()=>{ticking=null;});
    return ticking;
  }
  async function download(owner,id,assetId){
    check(/^[a-f0-9]{64}$/.test(owner),'PRODUCTION_AUTH_REQUIRED',401);
    projectRow(owner,id);
    const record=sql('SELECT info FROM assets WHERE project=? AND id=?').get(id,assetId??'');
    check(record,'PRODUCTION_NOT_FOUND',404);
    const asset=JSON.parse(record.info);
    check((await stat(asset.path)).isFile(),'PRODUCTION_NOT_FOUND',404);
    return asset;
  }
  return {execute,tick,download,close(){if(db){db.close();db=undefined;}}};
}

