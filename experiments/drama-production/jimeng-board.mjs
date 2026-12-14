// Convert a reviewed workbench export into a local request. This module does no network I/O.
import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const hash = value => createHash('sha256').update(value).digest('hex');
const help = `用法
  node jimeng-board.mjs 制作单.json 请求.json --shots H05,H06 --duration 12 [--image 图1.png --image 图2.jpg]

按工作台顺序选择已确认的镜头，只使用修改后的画面与台词。时长为 4–15 秒。
参考图路径相对于当前目录。图片与镜头一一对应时，按次序绑定。输出只写到本地。
下一步用 jimeng.mjs prepare 请求.json 回执目录 核对内容。生成视频须另行确认并提交。`;

export async function boardRequest(board, shotIds, duration, images, destination) {
  if (board?.schema !== 'dramago-production-board-v1' || !Array.isArray(board.shots) ||
      !Number.isSafeInteger(board.revision) || board.revision < 1 ||
      typeof board.id !== 'string' || !board.id || typeof board.source_version_id !== 'string' || !board.source_version_id)
    throw new Error('无效的 DramaGo 制作单，请从工作台下载已确认版本。');
  // Original v1 downloads omit approved but were exported only from approved boards.
  if (Object.hasOwn(board, 'approved') && board.approved !== true) throw new Error('分镜尚未确认。');
  if (typeof board.source_text !== 'string' || hash(board.source_text) !== board.source_hash)
    throw new Error('原稿与版本指纹不一致，请重新下载制作单。');
  if (!Number.isInteger(duration) || duration < 4 || duration > 15) throw new Error('时长必须是 4–15 秒的整数。');
  if (!shotIds.length || shotIds.some(id=>!/^H\d{2,}$/.test(id)) || new Set(shotIds).size !== shotIds.length)
    throw new Error('请提供明确且不重复的镜头编号，例如 H05,H06。');
  const boardIds = board.shots.map(shot=>shot?.id);
  if (new Set(boardIds).size !== boardIds.length) throw new Error('制作单有重复镜号。');
  const chosen = board.shots.filter(shot=>shotIds.includes(shot?.id));
  if (chosen.length !== shotIds.length || chosen.some((shot,i)=>shot.id!==shotIds[i]))
    throw new Error('镜头编号不存在或顺序与制作单不一致。');
  if (chosen.some(shot=>typeof shot.visual!=='string' || !shot.visual.trim())) throw new Error('所选镜头的画面与台词为空。');
  if (images.length > 9) throw new Error('最多提供 9 张参考图。');
  const imageDigests = [];
  for (const image of images) {
    if (!/\.(png|jpg|jpeg)$/i.test(image)) throw new Error('参考图须是 PNG 或 JPEG 文件。');
    imageDigests.push(hash(await readFile(image)));
  }
  const prompt = ['制作一段竖屏有声短剧。人物与服装在前后镜头保持一致。按列出的镜头顺序演出，以画面与台词为准，保留原句和说话人，不增加台词或字幕。'];
  if (images.length && images.length!==chosen.length) prompt.push('使用输入图片作为整体视觉参考。');
  chosen.forEach((shot,i)=>{
    const reference = images.length === chosen.length ? '，参考@图片'+(i+1) : '';
    prompt.push(shot.id+reference+'：'+shot.visual);
  });
  const content=prompt.join('\n');
  if (content.length>8192) throw new Error('所选分镜文字过长，请缩小选择范围。');
  const source = { workId: board.id, sourceVersion: board.source_version_id, sourceHash: board.source_hash,
    boardRevision: board.revision, shotIds };
  const revisionHash = hash(JSON.stringify({source,content,duration,imageDigests}));
  return { id:'board-'+revisionHash, prompt:content, duration,
    images:images.map(file=>path.relative(path.dirname(path.resolve(destination)),path.resolve(file))),
    storyboard:{ ...source, revisionHash } };
}

async function main() {
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    shots:{type:'string'},duration:{type:'string'},image:{type:'string',multiple:true,default:[]},help:{type:'boolean'}
  }});
  if (values.help) return console.log(help);
  if (positionals.length!==2 || !values.shots || !values.duration) throw new Error(help);
  const [input,out]=positionals;
  const board=JSON.parse((await readFile(input,'utf8')).replace(/^\uFEFF/,''));
  const request=await boardRequest(board,values.shots.split(',').map(id=>id.trim()),Number(values.duration),values.image,out);
  const data=JSON.stringify(request,null,2)+'\n';
  const temporary=path.resolve(out)+'.'+randomUUID()+'.tmp';
  await writeFile(temporary,data,{flag:'wx',mode:0o600});
  try {
    try { await link(temporary,out); }
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      if (await readFile(out,'utf8')!==data) throw new Error('输出文件已存在且内容不同，请为新版本指定另一个文件名。');
    }
  } finally { await unlink(temporary); }
  console.log('已准备 '+request.storyboard.shotIds.join('、')+'，'+request.duration+' 秒。未提交生成任务。');
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
