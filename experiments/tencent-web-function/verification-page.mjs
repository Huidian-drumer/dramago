// Shared HTML for the short-lived verification gateway. Credentials are accepted
// by the gateway's POST handler, never supplied to or rendered by this module.
const escape = value => String(value ?? '').replace(/[&<>"']/gu, character =>
  ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[character]));

const phases = {
  key: {title: '配置本次测试', tone: 'info', detail: '填写测试 Key 后，将依次验收扩写、改写和续写。'},
  waiting: {title: '准备进行验收', tone: 'info', detail: '登录和测试配置完成后，可以开始本次验收。'},
  running: {title: '正在验收创作流程', tone: 'info', detail: '请保持结果页面打开，完成的项目会逐项显示。'},
  complete: {title: '本次验收已结束', tone: 'success', detail: '请查看每项结果，确认生成、审核与保存情况。'},
  expired: {title: '临时入口已关闭', tone: 'warning', detail: '本次入口的有效期已结束。继续验收需要重新打开入口。'},
  error: {title: '本次验收需要处理', tone: 'danger', detail: '请保留下面的提示，处理后再确认下一次测试。'}
};
const outcomes = {
  pending: {label: '等待开始', tone: 'info', mark: '·'},
  running: {label: '正在进行', tone: 'info', mark: '…'},
  passed: {label: '已通过并核对保存结果', tone: 'success', mark: '✓'},
  blocked: {label: '内容检查发现待处理项', tone: 'warning', mark: '!'},
  error: {label: '本项未完成', tone: 'danger', mark: '!'},
  skipped: {label: '本次未执行', tone: 'neutral', mark: '—'}
};
const localPath = value => {
  if (typeof value !== 'string' || !/^\/(?!\/)[A-Za-z0-9_./-]+$/u.test(value) || value.includes('..')) {
    throw new TypeError('VERIFICATION_LOCAL_PATH_REQUIRED');
  }
  return value;
};

export function renderVerificationPage({
  phase = 'waiting', calls = 0, operations = [], errorCode = '',
  action = '/__workbench/arm', closeAction = '/__workbench/close',
  stylesheet = '/workbench.css', refreshSeconds = 0
} = {}) {
  if (!phases[phase] || !Number.isInteger(calls) || calls < 0 || calls > 6 ||
      !Array.isArray(operations) || operations.length > 3) throw new TypeError('VERIFICATION_STATE_INVALID');
  localPath(action);
  localPath(closeAction);
  localPath(stylesheet);
  if (refreshSeconds !== 0 && (!Number.isInteger(refreshSeconds) || refreshSeconds < 3 || refreshSeconds > 60)) {
    throw new TypeError('VERIFICATION_REFRESH_INVALID');
  }
  const entries = operations.map(item => {
    if (!item || !outcomes[item.state]) throw new TypeError('VERIFICATION_OPERATION_INVALID');
    return {...item, ...outcomes[item.state]};
  });
  const unsuccessful = entries.some(item => ['error', 'blocked', 'skipped'].includes(item.state));
  const configuration = phases[phase];
  const tone = phase === 'complete' && (entries.length !== 3 || unsuccessful) ? 'warning' : configuration.tone;
  const code = /^[A-Z0-9_]{1,70}$/u.test(errorCode) ? errorCode : '';
  const rows = entries.map(item => `<li data-tone="${item.tone}">
    <span class="verification-step-mark" aria-hidden="true">${item.mark}</span>
    <div><strong>${escape(item.name)}</strong><p>${escape(item.label)}</p>${item.code && /^[A-Z0-9_]{1,70}$/u.test(item.code) ? `<small class="form-diagnostics">${escape(item.code)}</small>` : ''}</div>
  </li>`).join('');
  const keyForm = `<section class="verification-disclosure">
      <h2>本次会做什么</h2>
      <p>仅使用三篇虚构测试稿。每篇生成和审核各一次，最多发出 <strong>6 次 DeepSeek 请求</strong>，费用以服务商账单为准。</p>
      <p>Key 通过 HTTPS 发到你的服务器，临时保存在测试进程内存中。测试结束后会清除。</p>
    </section>
    <form class="verification-form" method="post" action="${escape(action)}" autocomplete="off">
      <label for="verificationKey">DeepSeek API Key</label>
      <input id="verificationKey" name="key" type="password" required minlength="15" maxlength="220" autocomplete="new-password" spellcheck="false" aria-describedby="keyHelp">
      <small id="keyHelp">请在此输入完整 Key。</small>
      <button class="primary-button" name="consent" value="six">配置 Key 并开始三项测试</button>
    </form>`;
  const actions = phase !== 'key' && phase !== 'expired' && phase !== 'running'
    ? `<form class="verification-close" method="post" action="${escape(closeAction)}"><button class="secondary-button">关闭测试入口</button></form>` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="same-origin">
  <meta name="robots" content="noindex, nofollow">
  ${refreshSeconds && phase === 'running' ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''}
  <title>${configuration.title} · 开戏 DramaGo</title>
  <link rel="stylesheet" href="${escape(stylesheet)}">
</head>
<body class="verification-page">
  <main class="verification-shell">
    <header class="verification-heading"><span class="verification-brand" aria-hidden="true">D</span><p>开戏 DramaGo · 流程验收</p><h1>${configuration.title}</h1></header>
    <div class="verification-status" data-tone="${tone}" role="${phase === 'error' ? 'alert' : 'status'}" aria-live="polite">
      <p>${configuration.detail}</p>${phase !== 'key' ? `<strong>本次已发出 ${calls} / 6 次模型请求</strong>` : ''}
    </div>
    ${phase === 'key' ? keyForm : rows ? `<ol class="verification-steps" aria-label="各项验收结果">${rows}</ol>` : ''}
    ${code ? `<p class="form-diagnostics">提示代码 · ${escape(code)}</p>` : ''}
    ${phase === 'expired' ? '<p class="verification-help">请联系负责验收的人员重新打开临时入口，再配置本次测试。</p>' : ''}
    ${phase === 'running' ? '<p class="verification-help">当前状态仅反映已收到的结果。</p>' : ''}
    ${actions}
    <footer class="verification-footer">临时验收入口</footer>
  </main>
</body>
</html>`;
}
