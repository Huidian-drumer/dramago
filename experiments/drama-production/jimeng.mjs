// Internal, single-account sample runner. Only submit can create a billable provider job.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fixedSettings = { model: 'seedance2.0fast', ratio: '9:16', resolution: '720p' };

async function readJson(file) {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

async function record(file, data) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
  await rename(temporary, file);
}

export function parseReport(stdout = '', stderr = '') {
  const report = {};
  for (const stream of [stdout, stderr]) {
    const start = stream.indexOf('{'), end = stream.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const payload = JSON.parse(stream.slice(start, end + 1));
        if (validTaskId(payload?.submit_id)) report.submit_id ??= payload.submit_id;
        if (['querying', 'success', 'fail'].includes(payload?.gen_status)) report.gen_status ??= payload.gen_status;
      } catch { /* The CLI may write progress lines around a plain key=value receipt. */ }
    }
    report.submit_id ??= stream.match(/^\s*submit_id\s*[:=]\s*([A-Za-z0-9_-]{1,160})\s*$/m)?.[1];
    report.gen_status ??= stream.match(/^\s*gen_status\s*[:=]\s*(querying|success|fail)\s*$/m)?.[1];
  }
  return report;
}

async function runOfficial(args) {
  let binary = process.env.DRAMAGO_DREAMINA_BIN;
  if (!binary && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const scoped = path.join(process.env.LOCALAPPDATA, 'DramaGo', 'tools', 'jimeng', 'dreamina.exe');
    if (await access(scoped).then(() => true, () => false)) binary = scoped;
  }
  try {
    const result = await execute(binary || 'dreamina', args, {
      timeout: 180000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8'
    });
    return parseReport(result.stdout, result.stderr);
  } catch (error) {
    // A failed exit can follow acceptance. Recover any receipt, never print the provider output.
    const report = parseReport(error.stdout || '', error.stderr || '');
    if (report.submit_id) return report;
    throw new Error(error.code === 'ENOENT' ? 'DREAMINA_NOT_FOUND' : 'DREAMINA_CALL_FAILED');
  }
}

function validTaskId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);
}

async function describe(request, sourceDir) {
  const { prompt, duration, images = [] } = request;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8192)
    throw new Error('PROMPT_REQUIRED_OR_TOO_LONG');
  if (!Number.isInteger(duration) || duration < 4 || duration > 15)
    throw new Error('DURATION_MUST_BE_4_TO_15_SECONDS');
  if (!Array.isArray(images) || images.length > 9) throw new Error('INVALID_IMAGE_LIST');
  const references = [];
  for (const file of images) {
    if (typeof file !== 'string' || !/\.(?:png|jpe?g)$/i.test(file)) throw new Error('PNG_OR_JPEG_REQUIRED');
    const location = path.resolve(sourceDir, file);
    references.push({ location, sha256: digest(await readFile(location)) });
  }
  const settings = { ...fixedSettings, prompt, duration, images: references.map(r => r.sha256) };
  return { settings, references, fingerprint: digest(JSON.stringify(settings)) };
}

function generationArgs(settings, images) {
  const args = [images.length ? 'multimodal2video' : 'text2video'];
  for (const file of images) args.push('--image', file);
  args.push('--model_version=' + settings.model, '--prompt=' + settings.prompt,
    '--duration=' + settings.duration, '--ratio=' + settings.ratio,
    '--video_resolution=' + settings.resolution, '--poll=0');
  return args;
}

function stateOf(report) {
  if (report.gen_status === 'success') return 'succeeded';
  if (report.gen_status === 'fail') return 'failed';
  if (report.gen_status === 'querying') return 'processing';
  return 'unconfirmed';
}

async function downloadedVideos(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const location = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await downloadedVideos(location));
    else if (entry.isFile() && /\.(mp4|mov|webm)$/i.test(entry.name) && (await stat(location)).size > 0)
      files.push(location);
  }
  return files;
}

async function receiptFor(dir) {
  try {
    return await readJson(path.join(dir, 'receipt.json'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await access(dir); // Distinguish an ambiguous in-flight call from a never-started task.
    return { state: 'submission_unknown', note: 'Check dreamina list_task before any further paid action.' };
  }
}

export async function jimeng(action, requestFile, receiptFolder, { confirmed = false, run = runOfficial } = {}) {
  if (!['prepare', 'submit', 'status', 'download'].includes(action)) throw new Error('UNKNOWN_COMMAND');
  const request = await readJson(requestFile);
  if (!validTaskId(request.id) || /^(__proto__|con|prn|aux|nul|com\d|lpt\d)$/i.test(request.id))
    throw new Error('INVALID_SAMPLE_ID');
  const dir = path.resolve(receiptFolder, request.id);
  const reservation = path.join(dir, 'submission');
  if (action === 'prepare' || action === 'submit') {
    const { settings, references, fingerprint } = await describe(request, path.dirname(path.resolve(requestFile)));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const approvedPlan = path.join(dir, 'review-' + fingerprint + '.json');
    if (action === 'prepare') {
      const summary = { state: 'prepared', sample: request.id, fingerprint, ...settings,
        cost: 'provider_credits_unquoted', maxSubmissions: 1 };
      await record(approvedPlan, summary);
      return summary;
    }
    if (!confirmed) throw new Error('ONE_PAID_JOB_CONFIRMATION_REQUIRED');
    const review = await readJson(approvedPlan).catch(() => null);
    if (review?.fingerprint !== fingerprint) throw new Error('PREPARE_CURRENT_INPUT_FIRST');
    // Stage exact reviewed bytes before claiming the only submission slot.
    const paths = [];
    for (const [i, ref] of references.entries()) {
      const bytes = await readFile(ref.location);
      if (digest(bytes) !== ref.sha256) throw new Error('IMAGE_CHANGED_PREPARE_AGAIN');
      const copy = path.join(dir, 'ref-' + i + '-' + ref.sha256 + path.extname(ref.location).toLowerCase());
      try { await writeFile(copy, bytes, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if (error.code !== 'EEXIST' || digest(await readFile(copy)) !== ref.sha256) throw error;
      }
      paths.push(copy);
    }
    try { await mkdir(reservation, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await receiptFor(reservation);
      if (existing.fingerprint && existing.fingerprint !== fingerprint) throw new Error('SAMPLE_ID_ALREADY_SUBMITTED');
      return existing;
    }
    await record(path.join(reservation, 'intent.json'), { fingerprint, startedAt: new Date().toISOString() });
    const result = await run(generationArgs(settings, paths)).catch(() => ({}));
    if (!validTaskId(result.submit_id)) return receiptFor(reservation);
    const receipt = { fingerprint, taskId: result.submit_id, state: stateOf(result) };
    await record(path.join(reservation, 'receipt.json'), receipt);
    return receipt;
  }
  const receipt = await receiptFor(reservation);
  if (!receipt.taskId) return receipt;
  const args = ['query_result', '--submit_id=' + receipt.taskId];
  const output = path.join(dir, 'media');
  if (action === 'download') {
    await mkdir(output, { recursive: true, mode: 0o700 });
    args.push('--download_dir=' + output);
  }
  const result = await run(args);
  if (result.submit_id && result.submit_id !== receipt.taskId) throw new Error('TASK_ID_MISMATCH');
  const status = { ...receipt, state: stateOf(result) };
  if (action === 'download' && status.state === 'succeeded') {
    status.files = await downloadedVideos(output);
    if (!status.files.length) throw new Error('MEDIA_DOWNLOAD_NOT_VERIFIED');
  }
  await record(path.join(dir, 'last-query.json'), { ...status, checkedAt: new Date().toISOString() });
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [action, request, folder, flag, ...extra] = process.argv.slice(2);
  if (!request || !folder || extra.length || (flag && (action !== 'submit' || flag !== '--confirm-one-paid-job'))) {
    console.error('Usage: node jimeng.mjs prepare|submit|status|download request.json receipt-folder [--confirm-one-paid-job]');
    process.exitCode = 1;
  } else {
    try {
      const result = await jimeng(action, request, folder, { confirmed: flag === '--confirm-one-paid-job' });
      console.log(JSON.stringify(result, null, 2));
      if (['submission_unknown','failed','unconfirmed'].includes(result.state)) process.exitCode = 2;
    } catch (error) {
      console.error(error.code || (/^[A-Z_0-9]+$/.test(error.message) ? error.message : 'JIMENG_OPERATION_FAILED'));
      process.exitCode = 1;
    }
  }
}
