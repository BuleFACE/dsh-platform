/**
 * 内嵌等待页（不引任何外网/本地外部资源，单文件 data URL 自包含）。
 * 四态：
 *   waiting  连接中/启动中（轮询本地服务）
 *   ready    本壳自管实例已就绪，即将进入门户
 *   external 外部实例运行中（本壳不拉起、不停止）
 *   error    超时/失败，中文错误文案 + 重试按钮
 * 动态字段全部走 textContent 填充，避免注入。
 */

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>DSH 工作台</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    background: #f2f5f9; color: #1f2d3d;
  }
  .card {
    width: min(680px, 92vw); background: #fff; border: 1px solid #dce3ec; border-radius: 14px;
    padding: 36px 34px; box-shadow: 0 8px 28px rgba(31,45,61,.10);
  }
  h1 { font-size: 22px; margin: 0 0 6px; }
  .sub { color: #5b6b7b; font-size: 14px; margin-bottom: 22px; }
  .row { display: flex; align-items: center; gap: 12px; margin: 14px 0; }
  .spinner {
    width: 20px; height: 20px; border: 3px solid #d6e2f0; border-top-color: #2f6fed;
    border-radius: 50%; animation: spin 0.9s linear infinite; flex: none;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .message { font-size: 16px; }
  .meta { font-size: 13px; color: #5b6b7b; margin-top: 10px; }
  pre {
    background: #f6f8fb; border: 1px solid #e3eaf2; border-radius: 8px; padding: 12px;
    font-size: 12.5px; white-space: pre-wrap; word-break: break-all; max-height: 180px; overflow: auto;
    margin: 12px 0 0;
  }
  .actions { margin-top: 22px; display: flex; gap: 12px; flex-wrap: wrap; }
  button {
    padding: 10px 22px; font-size: 15px; border: 0; border-radius: 8px;
    background: #2f6fed; color: #fff; cursor: pointer;
  }
  button:hover { background: #245dc9; }
  button.secondary { background: #fff; color: #2f6fed; border: 1px solid #2f6fed; }
  button:disabled { background: #c9d3df; color: #fff; cursor: not-allowed; border: 0; }
  .hidden { display: none; }
  .error h1 { color: #b42318; }
  .note { font-size: 13px; color: #8a6d3b; margin-top: 10px; }
</style>
</head>
<body>
  <div class="card" id="card">
    <h1 id="title">DSH 工作台</h1>
    <div class="sub" id="sub">正在连接本地服务…</div>
    <div class="row">
      <div class="spinner" id="spinner"></div>
      <div class="message" id="message">正在启动本地服务，请稍候…</div>
    </div>
    <div class="meta" id="meta"></div>
    <pre id="healthz" class="hidden"></pre>
    <div class="actions">
      <button id="retry" class="hidden">重试</button>
      <button id="openPortal" class="secondary hidden">打开门户</button>
      <button id="stopCore" class="secondary hidden">停止本地服务</button>
    </div>
    <div class="note" id="stopNote"></div>
  </div>
<script>
  function apply(s) {
    var card = document.getElementById('card');
    var title = document.getElementById('title');
    var sub = document.getElementById('sub');
    var message = document.getElementById('message');
    var meta = document.getElementById('meta');
    var spinner = document.getElementById('spinner');
    var healthz = document.getElementById('healthz');
    var retry = document.getElementById('retry');
    var openPortal = document.getElementById('openPortal');
    var stopCore = document.getElementById('stopCore');
    var stopNote = document.getElementById('stopNote');
    if (!s) return;
    card.classList.toggle('error', s.phase === 'error');
    spinner.classList.toggle('hidden', s.phase !== 'waiting');
    title.textContent = s.phase === 'error' ? '本地服务暂不可用'
      : s.phase === 'external' ? 'DSH 工作台（外部实例）' : 'DSH 工作台';
    sub.textContent = '门户：' + s.portalUrl + '  服务：' + s.coreUrl;
    message.textContent = s.message || '';
    var metaParts = [];
    if (s.adapter) metaParts.push('适配器：' + s.adapter);
    if (s.ownedPids && s.ownedPids.length) metaParts.push('壳自管子进程 PID：' + s.ownedPids.join(', '));
    metaParts.push('已等待 ' + Math.round(s.elapsedMs / 1000) + ' 秒');
    meta.textContent = metaParts.join('  ');
    if (s.healthzRaw) { healthz.textContent = s.healthzRaw; healthz.classList.remove('hidden'); }
    else { healthz.classList.add('hidden'); }

    retry.classList.toggle('hidden', s.phase !== 'error');
    openPortal.classList.toggle('hidden', s.phase !== 'ready' && s.phase !== 'external');

    var showStop = s.source === 'owned' || s.source === 'external';
    stopCore.classList.toggle('hidden', !showStop);
    stopCore.disabled = !s.stopAllowed;
    if (s.source === 'external') {
      stopNote.textContent = '该服务由外部启动，本壳不会停止它。';
    } else if (s.source === 'owned') {
      stopNote.textContent = '仅停止本壳自己拉起的进程；外部实例不受影响。';
    } else {
      stopNote.textContent = '';
    }
  }
  function retry() {
    if (window.dshShell && typeof window.dshShell.retry === 'function') { window.dshShell.retry(); }
    else { location.reload(); }
  }
  function openPortal() {
    if (window.dshShell && typeof window.dshShell.openPortal === 'function') { window.dshShell.openPortal(); }
  }
  function stopCore() {
    if (window.dshShell && typeof window.dshShell.stopCore === 'function') { window.dshShell.stopCore(); }
  }
  document.getElementById('retry').addEventListener('click', retry);
  document.getElementById('openPortal').addEventListener('click', openPortal);
  document.getElementById('stopCore').addEventListener('click', stopCore);
  if (window.dshShell && typeof window.dshShell.onStatus === 'function') {
    window.dshShell.onStatus(apply);
  }
</script>
</body>
</html>`;

/** 生成等待页 data URL（自包含，不依赖外部文件）。 */
export function waitPageUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(PAGE_HTML)}`;
}
