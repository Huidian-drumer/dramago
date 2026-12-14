// Browser-only, deterministic breakdown. Each original nonempty line belongs to exactly one shot.
export const SCREENPLAY_BREAKDOWN = 'screenplay-v1';
const shotLimit = 80;

function nonemptyLines(content) {
  return content.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean);
}

// Previous releases used line grouping for their source-index mapping.
function originalLineGroups(lines) {
  const groupSize = Math.max(1, Math.ceil(lines.length / shotLimit));
  const shots = [];
  for (let i = 0; i < lines.length; i += groupSize) shots.push(lines.slice(i, i + groupSize).join('\n'));
  return shots;
}

const sceneHeading = /^(?:[\[［【]S\d+[\]］】]|第[\d一二三四五六七八九十百零〇两]+[场幕集]|(?:内景|外景|内外景)(?:[\s·.：:/—-]|$)|(?:场景|场次)\s*[：:\d一二三四五六七八九十]|(?:INT\.?\/EXT\.?|INT\.|EXT\.)\s|\d{1,3}[-－]\d{1,3}\s)/iu;
const beatCue = /^(?:[\[［【](?:B|H)\d+[\]］】]|[△▲]|镜头\s*[\d一二三四五六七八九十]+|(?:动作|画面)\s*[：:])/iu;
const dialogueCue = /^(?:[\[［【]D\d+[\]］】]|[\p{L}\p{N}·・_]{1,20}(?:\s*[（(][^()（）\n]{1,36}[）)])?\s*[：:])/iu;
const sourceMetadata = /^(?:《[^》]+》$|(?:片名|剧名|类型|题材|人物|角色|时间|地点|时长|集数|出场人物)\s*[：:]|(?:单集(?:微短剧|短剧)?|微短剧|短剧)\s*·)/u;
function unfinishedDialogue(line) {
  return /[：:]\s*[“「『"]?$/u.test(line) ||
    [['“','”'],['「','」'],['『','』']].some(([opening,closing]) => line.lastIndexOf(opening)>line.lastIndexOf(closing));
}
const editorialHeading = line => line.replace(/^#{1,6}\s+/u, '');

export function productionShots(content, savedBoard) {
  const lines = nonemptyLines(content);
  if (savedBoard != null && !Object.hasOwn(savedBoard, 'breakdown')) return originalLineGroups(lines);
  const shots = [];
  let headings = [], current = [], explicitBeat = false, spoke = false;
  function flush() {
    if (current.length) shots.push(current.join('\n'));
    current = []; explicitBeat = false; spoke = false;
  }
  function start(line, beat = false) {
    flush(); current = headings; headings = []; current.push(line); explicitBeat = beat;
  }
  for (let i=0; i<lines.length; i++) {
    const line=lines[i];
    const text = editorialHeading(line);
    if (sceneHeading.test(text) || sourceMetadata.test(text)) {
      flush(); headings.push(line); continue;
    }
    if (beatCue.test(text)) { start(line, true); continue; }
    const separateSpeaker = /^[\p{L}·]{1,12}(?:[（(][^()（）\n]{1,20}[）)])?$/u.test(text) &&
      /^[“「『"]/u.test(lines[i+1] || '');
    if (dialogueCue.test(text) || separateSpeaker) {
      if (!current.length || (spoke && !explicitBeat)) start(line);
      else current.push(line);
      if (separateSpeaker) current.push(lines[++i]);
      spoke = true; continue;
    }
    if (current.length && (explicitBeat || (spoke && unfinishedDialogue(current.at(-1))))) current.push(line);
    else start(line);
  }
  if (headings.length) { // A trailing scene cue is still part of the user's screenplay.
    if (!current.length && shots.length) current.push(shots.pop());
    current.push(...headings);
  }
  flush();
  if (shots.length <= shotLimit) return shots;
  const grouped = Array.from({length:shotLimit}, () => []);
  shots.forEach((shot,i) => grouped[Math.floor(i * shotLimit / shots.length)].push(shot));
  return grouped.map(group => group.join('\n'));
}
