import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function indexById(records, label) {
  if (!Array.isArray(records)) throw new Error('缺少' + label);
  const index = new Map();
  for (const record of records) {
    if (!record?.id || index.has(record.id)) throw new Error(label + '编号缺失或重复');
    index.set(record.id, record);
  }
  return index;
}

function required(index, id, label) {
  if (!index.has(id)) throw new Error('未找到' + label + ' ' + id);
  return index.get(id);
}

export function makeSamplePlan(project, references) {
  const shots = indexById(project.shots, '镜头');
  const lines = indexById(project.dialogue, '台词');
  const actors = indexById(project.characters, '角色');
  if (!references.length || references.length > 9) throw new Error('请选择 1 至 9 个参考镜头');
  const timeline = [];
  const subtitles = [];
  let elapsed = 0;
  let originalEnd = -1;
  for (const [i, reference] of references.entries()) {
    const shot = required(shots, reference.shot, '镜头');
    if (typeof reference.image !== 'string' || !reference.image.trim()) throw new Error('镜头缺少参考图');
    if (![shot.in_ms, shot.out_ms].every(Number.isSafeInteger) || shot.in_ms < 0 ||
        shot.in_ms < originalEnd || shot.out_ms <= shot.in_ms) throw new Error('镜头时间或顺序无效');
    const duration = shot.out_ms - shot.in_ms;
    const cues = [];
    let cueEnd = shot.in_ms;
    for (const lineId of shot.dialogue_ids) {
      const line = required(lines, lineId, '台词');
      const character = required(actors, line.character_id, '角色');
      if (![line.in_ms, line.out_ms].every(Number.isSafeInteger) ||
          line.in_ms < cueEnd || line.out_ms > shot.out_ms || line.in_ms >= line.out_ms ||
          line.beat_id !== shot.beat_id) throw new Error('台词与镜头时段不符 ' + lineId);
      const cue = { id: lineId, speaker: character.name, text: line.text,
        in_ms: elapsed + line.in_ms - shot.in_ms, out_ms: elapsed + line.out_ms - shot.in_ms };
      cues.push(cue);
      subtitles.push(cue);
      cueEnd = line.out_ms;
    }
    timeline.push({ shot: shot.id, from_ms: elapsed, to_ms: elapsed + duration,
      image: reference.image, reference: i + 1, framing: shot.framing, visual: shot.visual, sound: shot.sound, cues });
    elapsed += duration;
    originalEnd = shot.out_ms;
  }
  if (elapsed < 4000 || elapsed > 15000) throw new Error('即梦单条样片需要 4 至 15 秒，请缩小或调整镜头范围');
  const seconds = ms => String(ms / 1000);
  const prompt = ['《' + project.title + '》竖屏有声短剧。普通话同期对白，按标注的角色、顺序、时间说原句，只有说话人开口。保持同一人物、服装、空间、道具关系。请保留环境声，不加配乐、字幕、文字或水印。'];
  for (const shot of timeline) {
    prompt.push(seconds(shot.from_ms) + '–' + seconds(shot.to_ms) + '秒，参考@图片' + shot.reference +
      '，' + shot.framing + '。' + shot.visual + ' ' + shot.sound);
    for (const cue of shot.cues) prompt.push(seconds(cue.in_ms) + '–' + seconds(cue.out_ms) + '秒，' + cue.speaker + '：“' + cue.text + '”');
  }
  const duration = Math.ceil(elapsed / 1000);
  if (duration * 1000 > elapsed) prompt.push('最后保持尾帧和现场环境音至结束。');
  const id = [project.id, ...timeline.map(s => s.shot)].join('-');
  return { request: { id, prompt: prompt.join('\n'), duration, images: timeline.map(s => s.image) },
    edit: { format: 'dramago-sample-edit-v1', source_project: project.id, title: project.title,
      edit_duration_ms: elapsed, requested_duration_seconds: duration, timeline }, subtitles };
}

function timestamp(ms) {
  const pad = (value, width) => String(value).padStart(width, '0');
  return pad(Math.floor(ms / 3600000), 2) + ':' + pad(Math.floor(ms / 60000) % 60, 2) + ':' +
    pad(Math.floor(ms / 1000) % 60, 2) + ',' + pad(ms % 1000, 3);
}

export function toSrt(cues) {
  return cues.map((cue, index) =>
    [index + 1, timestamp(cue.in_ms) + ' --> ' + timestamp(cue.out_ms), cue.text].join('\n')
  ).join('\n\n') + (cues.length ? '\n' : '');
}

async function writePlan([projectFile, destination, ...selection]) {
  if (!projectFile || !destination || !selection.length) {
    throw new Error('用法：node sample-plan.mjs 项目.json 输出目录 镜号=参考图文件名 […]；参考图须已放在输出目录中');
  }
  const project = JSON.parse((await readFile(projectFile, 'utf8')).replace(/^\uFEFF/, ''));
  const references = [];
  for (const value of selection) {
    const separator = value.indexOf('=');
    const shot = value.slice(0, separator);
    const image = value.slice(separator + 1);
    if (separator < 1 || path.basename(image) !== image || !/\.(png|jpe?g)$/i.test(image) ||
        !(await stat(path.join(destination, image))).isFile()) throw new Error('参考图无效 ' + value);
    references.push({ shot, image });
  }
  const plan = makeSamplePlan(project, references);
  await mkdir(destination, { recursive: true });
  const outputs = [
    ['jimeng-request.json', JSON.stringify(plan.request, null, 2) + '\n'],
    ['edit.json', JSON.stringify(plan.edit, null, 2) + '\n'],
    ['对白.srt', toSrt(plan.subtitles)],
  ];
  // An unchanged plan can be recreated; protect any human edits in an existing review folder.
  for (const [name, content] of outputs) {
    const existing = await readFile(path.join(destination, name), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing !== null && existing !== content) throw new Error('已有不同内容，请选择新目录：' + name);
  }
  for (const [name, content] of outputs) {
    try { await writeFile(path.join(destination, name), content, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST' || await readFile(path.join(destination, name), 'utf8') !== content) throw error;
    }
  }
  console.log('已准备 ' + plan.edit.timeline.length + ' 个镜头，剪辑时长 ' +
    plan.edit.edit_duration_ms / 1000 + ' 秒，即梦请求时长 ' + plan.request.duration + ' 秒。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  writePlan(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
