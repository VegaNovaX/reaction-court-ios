import { MODES, readPose, stance, Align, Streak, Trainer, report } from './core.mjs';

const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const video = $('camera');
const cameraFrame = $('camera-frame');
const stage = $('stage');
const views = ['home', 'training', 'result', 'history'];
const byId = new Map(MODES.map((mode) => [mode.id, mode]));
const verdict = {
  hit: ['漂亮', '正确出手', 'good', 'check'], held: ['稳住了', '正确忽略假信号', 'good', 'check'],
  early: ['抢早了', '先回到起始姿势，再等信号', 'bad', 'close'], wrong: ['方向不对', '做出与信号对应的动作', 'bad', 'close'],
  'false-start': ['假信号', '这一轮不应该出手', 'bad', 'close'], miss: ['慢了一拍', '没有及时检测到动作', 'bad', 'close'],
};
const dataKey = 'reaction-court:results:1';

let view = 'home', mode = null, state = 'idle';
let engine = null, align = null, base = null, streak = new Streak();
let lease = 0, stream = null, wakeLock = null;
let videoCallback = 0, fallbackFrame = 0, uiFrame = 0;
let detectorPromise = null, modelClock = -Infinity;
let lastInfer = -Infinity, lastFrame = -Infinity, lastSample = -Infinity, lastVideoTime = -1, weakSince = null;
let stageKey = '', liveText = '', hintText = '', latestFill = -1;
let savedInMemory = [];

for (const item of MODES) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'mode-card'; b.style.setProperty('--accent', item.color);
  b.innerHTML = `<span class="card-top"><span class="card-icon">${icon(item.glyph)}</span><span class="card-num">${item.no}</span></span><span class="card-en">${item.en}</span><strong>${item.name}</strong><span class="card-desc">${item.intro}</span><span class="card-link">${icon('next')}</span>`;
  b.addEventListener('click', () => openMode(item));
  $('mode-grid').append(b);
}
for (let i = 0; i < 12; i++) $('round-meter').append(document.createElement('span'));

function show(name, titleId) {
  view = name;
  for (const key of views) $(`${key}-view`).hidden = name !== key;
  window.scrollTo(0, 0);
  if (titleId) $(titleId).focus({ preventScroll: true });
}

function setMessage(message) {
  const box = $('camera-message');
  box.hidden = !message;
  box.textContent = message;
}

function setCameraLabels(status, hint) {
  if (liveText !== status) { liveText = status; $('camera-state').textContent = status; }
  if (hintText !== hint) { hintText = hint; $('camera-tag').textContent = hint; }
}

function setState(next) {
  state = next;
  const labels = { idle: '开启摄像头', loading: '正在启动…', paused: '继续训练', error: '重新开启摄像头' };
  const active = state === 'align' || state === 'playing';
  $('camera-action').hidden = active;
  $('camera-action').disabled = state === 'loading';
  $('camera-action-label').textContent = labels[state] ?? '开启摄像头';
  $('cancel-session').hidden = !(active || state === 'paused' || state === 'loading' || (state === 'error' && engine));
  $('align-track').hidden = state !== 'align';
  if (!active && state !== 'loading') setCameraLabels('未开启', '授权后显示');
  if (state === 'loading') setCameraLabels('启动中', '准备摄像头与动作识别');
  if (state === 'align') setCameraLabels('已开启', mode.input === 'step' ? '肩膀到双脚全部入镜' : '肩膀和手腕全部入镜');
  stageKey = '';
  drawStage(performance.now());
}

function openMode(chosen) {
  stopCamera();
  mode = chosen; engine = null; base = null;
  document.documentElement.style.setProperty('--mode', chosen.color);
  $('mode-title').textContent = chosen.name;
  $('mode-label').textContent = `${chosen.no} / ${chosen.en}`;
  $('mode-brief').textContent = chosen.intro;
  $('camera-help').textContent = chosen.setup;
  cameraFrame.classList.toggle('frame-step', chosen.input === 'step');
  setMessage('');
  show('training', 'mode-title');
  setState('idle');
}

function home() {
  stopCamera(); engine = null; base = null;
  show('home');
}

function stopCamera() {
  ++lease;
  if (videoCallback && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(videoCallback);
  if (fallbackFrame) cancelAnimationFrame(fallbackFrame);
  if (uiFrame) cancelAnimationFrame(uiFrame);
  videoCallback = fallbackFrame = uiFrame = 0;
  if (stream) { for (const track of stream.getTracks()) track.stop(); }
  stream = null;
  if (video.srcObject) { video.pause(); video.srcObject = null; }
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  cameraFrame.classList.remove('live');
  $('camera-state').classList.remove('live');
}

function pause(message) {
  if (view !== 'training') return;
  stopCamera();
  engine?.interrupt();
  base = null;
  setMessage(message);
  setState('paused');
}

function assets(name) { return new URL(`./assets/${name}`, import.meta.url).href; }

function loadDetector() {
  if (detectorPromise) return detectorPromise;
  detectorPromise = (async () => {
    const { FilesetResolver, PoseLandmarker } = await import(assets('vision/vision_bundle.mjs'));
    const files = await FilesetResolver.forVisionTasks(assets('vision'));
    return await PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: assets('pose-lite.task'), delegate: 'CPU' },
      runningMode: 'VIDEO', numPoses: 1, minPoseDetectionConfidence: 0.48,
      minPosePresenceConfidence: 0.51, minTrackingConfidence: 0.52,
    });
  })().catch((failure) => { detectorPromise = null; throw failure; });
  return detectorPromise;
}

function cameraError(err, phase) {
  const name = err?.name;
  if (phase === 'model') return '动作识别没有载入成功。确认网页仍能联网，然后点下方按钮重试。';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '没有取得摄像头权限。请在 Safari 的网站设置里允许相机，再点「重新开启摄像头」。如果你是从聊天软件内打开，可先选「在 Safari 打开」。';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有发现可用摄像头。请用有摄像头的 iPhone 打开此网页。';
  if (name === 'NotReadableError' || name === 'AbortError') return '摄像头暂时读不到。退出正在使用相机的其他网页或 App，再重试。';
  return '摄像头没有画面。请在 iPhone 的 Safari 中打开此链接，再试一次。';
}

async function startCamera() {
  if (state === 'loading' || !mode || view !== 'training') return;
  setMessage('');
  stopCamera(); engine?.interrupt();
  const current = lease;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    setState('error');
    setMessage('这个打开方式不能使用摄像头。请用分享菜单选择「在 Safari 打开」，再点「重新开启摄像头」。');
    return;
  }
  setState('loading');
  let phase = 'camera';
  try {
    const opened = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
      facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 },
    } });
    if (current !== lease) { for (const track of opened.getTracks()) track.stop(); return; }
    stream = opened;
    const track = stream.getVideoTracks()[0];
    if (!track) throw new DOMException('No video track', 'NotFoundError');
    track.addEventListener('ended', () => { if (current === lease) pause('摄像头已断开。回到站位后，点「继续训练」。'); }, { once: true });
    video.muted = true; video.defaultMuted = true;
    video.srcObject = stream;
    cameraFrame.classList.add('live');
    $('camera-state').classList.add('live');
    await video.play();
    if (current !== lease) return;
    phase = 'model';
    const model = await loadDetector();
    if (current !== lease) return;
    align = new Align(mode.input); base = null; streak = new Streak();
    lastInfer = -Infinity; lastFrame = -Infinity; lastSample = -Infinity; lastVideoTime = -1; weakSince = null; latestFill = -1;
    $('align-fill').style.width = '0%';
    setState('align');
    if (navigator.wakeLock?.request) {
      navigator.wakeLock.request('screen').then((lock) => {
        if (current === lease) wakeLock = lock; else lock.release().catch(() => {});
      }).catch(() => {});
    }
    frameLoop(model, current);
    renderLoop(current);
  } catch (err) {
    if (current !== lease) return;
    stopCamera();
    setState('error');
    setMessage(cameraError(err, phase));
    console.warn(`Reaction Court ${phase}:`, err?.name, err?.message);
  }
}

function frameLoop(model, run) {
  const hasVideoCallback = typeof video.requestVideoFrameCallback === 'function';
  const queue = () => {
    if (run !== lease) return;
    if (hasVideoCallback) videoCallback = video.requestVideoFrameCallback(loop);
    else fallbackFrame = requestAnimationFrame(loop);
  };
  function loop(_, meta) {
    if (run !== lease) return;
    queue();
    const now = performance.now();
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight || now - lastInfer < 41) return;
    if (!hasVideoCallback && video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime; lastInfer = now;
    const capture = meta?.captureTime;
    const wanted = Number.isFinite(capture) && capture > 0 && capture <= now + 2 && now - capture < 380 ? Math.min(capture, now) : now;
    const sampled = wanted > lastSample ? wanted : now;
    lastSample = sampled;
    try {
      modelClock = Math.max(now, modelClock + 0.01);
      const data = model.detectForVideo(video, modelClock);
      if (run !== lease) return;
      const landmarks = data?.landmarks?.[0];
      const pose = readPose(landmarks, mode.input, video.videoWidth / video.videoHeight);
      lastFrame = performance.now();
      onPose(pose, sampled, lastFrame);
    } catch (err) {
      if (run !== lease) return;
      stopCamera();
      const broken = detectorPromise;
      detectorPromise = null;
      broken?.then((handle) => handle.close?.()).catch(() => {});
      engine?.interrupt();
      setState('error'); setMessage('刚才无法读取摄像头画面，请重新开启后再练。');
      console.warn('Reaction Court pose:', err?.name, err?.message);
    }
  }
  queue();
}

function onPose(pose, sampled, now) {
  if (state === 'align') {
    const progress = align.sample(pose, now);
    const width = Math.round(100 * progress.fill);
    if (width !== latestFill) { latestFill = width; $('align-fill').style.width = `${width}%`; }
    setCameraLabels('已开启', !pose ? (mode.input === 'step' ? '需要看到肩膀、胯和双脚' : '需要看到肩膀和双手') : width ? '站位正确，保持一会儿' : (mode.input === 'step' ? '正对镜头，双脚站稳' : '把双手放到肩膀下方'));
    if (progress.base) {
      base = progress.base;
      engine ??= new Trainer(mode);
      streak.reset(); weakSince = null;
      setState('playing');
      if (window.innerWidth < 680 && stage.getBoundingClientRect().top < 44) stage.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
    return;
  }
  if (state !== 'playing') return;
  if (!pose || pose.leftSign !== base.leftSign) {
    weakSince ??= now; streak.reset();
    engine.observe({ valid: false }, now);
    if (now - weakSince > 230) setCameraLabels('未检测到', mode.input === 'step' ? '请回到起点，让双脚入镜' : '保持两只手和肩膀入镜');
    return;
  }
  weakSince = null;
  const movement = stance(pose, mode.input, base);
  const hit = streak.take(movement.gesture, sampled);
  engine.observe({ valid: true, neutral: movement.neutral, action: hit }, now);
  setCameraLabels('已开启', engine.phase === 'position' && !movement.neutral ? (mode.input === 'step' ? '回到标定的站位' : '请放下双手') : '已识别站位');
}

function renderLoop(run) {
  if (run !== lease) return;
  const now = performance.now();
  if (state === 'playing') {
    engine.tick(now);
    if (engine.phase === 'done') { showResult(); return; }
    if (now - lastFrame > 1300) setCameraLabels('画面暂停', '请保持网页在前台');
  }
  drawStage(now);
  uiFrame = requestAnimationFrame(() => renderLoop(run));
}

function lanes(left, right, type) {
  for (const [id, visible] of [['left-lane', left], ['right-lane', right]]) {
    const el = $(id);
    el.className = `cue-lane${visible ? ` active ${type}` : ''}`;
    el.innerHTML = !visible ? '' : type === 'ball' ? '<span class="ball-mark"></span>' : type === 'decoy' ? '×' : '◎';
  }
}

function stageText(look, top, title, subtitle, graphic = '') {
  stage.dataset.look = look;
  $('stage-status').textContent = top;
  $('cue-title').textContent = title;
  $('cue-sub').textContent = subtitle;
  $('cue-symbol').innerHTML = graphic;
}

function drawCue() {
  const cue = engine.cue;
  const left = cue === 'left';
  const direction = left ? '左' : '右';
  if (cue === 'hold') {
    if (mode.id === 'arena') lanes(true, true, 'decoy');
    stageText('hold', '不要动', mode.id === 'goal' ? '假射门' : '不动', '保持原位', icon('close'));
    return;
  }
  if (cue === 'any') { stageText('go', '行动', '抬手！', '任意一只手', icon('flash')); return; }
  if (mode.id === 'arena' || mode.id === 'goal') lanes(left, !left, mode.id === 'arena' ? 'target' : 'ball');
  stageText('cue', '行动', mode.input === 'step' ? `向${direction}迈步` : `抬${direction}手`,
    mode.id === 'arena' ? '真靶 · 立即出手' : mode.id === 'goal' ? '真射门 · 同侧迈出一步' : '看方向再出手', `<span class="cue-arrow">${left ? '←' : '→'}</span>`);
}

function drawStage(now) {
  if (!mode || view !== 'training') return;
  const key = `${state}/${engine?.phase ?? '-'}/${engine?.index ?? 0}/${engine?.last?.code ?? '-'}:${weakSince !== null && now - weakSince > 230}`;
  if (key === stageKey) return;
  stageKey = key;
  lanes(false, false, '');
  const n = engine?.index ?? 0;
  $('progress-label').textContent = n ? `已完成 ${n} / 12 轮` : '体感输入';
  $('round-info').textContent = state === 'playing' ? `第 ${Math.min(n + (engine.phase === 'feedback' ? 0 : 1), 12)} / 12 轮` : '12 轮 / 体感';
  [...$('round-meter').children].forEach((bar, i) => {
    const row = engine?.results[i];
    bar.className = row ? ['hit', 'held'].includes(row.code) ? 'filled' : 'wrong' : i === n && state === 'playing' ? 'current' : '';
  });
  if (state === 'idle') { stageText('setup', '待开始', '准备开始', '先固定手机，再开启摄像头', icon(mode.glyph)); return; }
  if (state === 'loading') { stageText('setup', '正在启动', '正在准备', '首次需载入动作识别模型', icon('camera')); return; }
  if (state === 'paused') { stageText('setup', '已暂停', '训练已暂停', '继续后会重新确认站位', icon('body')); return; }
  if (state === 'error') { stageText('setup', '待重新开启', '摄像头未就绪', '完成相机设置后再继续', icon('camera')); return; }
  if (state === 'align') { stageText('position', '正在校准', '站进画面', mode.input === 'step' ? '正对镜头，双脚站稳不动' : '正对镜头，双手自然下垂', icon('body')); return; }
  if (engine.phase === 'position') {
    const missing = weakSince !== null && now - weakSince > 230;
    stageText('position', missing ? '请回到镜头内' : '回到起点', missing ? '请回到画面里' : '就位', mode.input === 'step' ? '回到标定的站位' : '两只手放下，再等提示', icon('body')); return;
  }
  if (engine.phase === 'waiting') { stageText('waiting', '等待信号', '等信号…', '保持站位，不要提前动', icon('target')); return; }
  if (engine.phase === 'cue') { drawCue(); return; }
  if (engine.phase === 'feedback') {
    const [title, description, look, shape] = verdict[engine.last.code];
    stageText(look, '本轮结果', title, engine.last.ms === null ? description : `约 ${engine.last.ms} 毫秒 · ${description}`, icon(shape));
  }
}

function validResult(row) {
  return !!(row && byId.has(row.id) && Number.isFinite(row.time) && row.time >= 0 && row.time <= 8.64e15 &&
    Number.isFinite(row.accuracy) && row.accuracy >= 0 && row.accuracy <= 100 && (row.typical === null || (Number.isFinite(row.typical) && row.typical >= 0 && row.typical <= 6000)));
}

function historyRows() {
  try { const stored = JSON.parse(localStorage.getItem(dataKey) ?? '[]'); return Array.isArray(stored) ? stored.filter(validResult).slice(0, 24) : []; }
  catch { return savedInMemory; }
}

function save(row) {
  savedInMemory = [row, ...historyRows()].slice(0, 24);
  try { localStorage.setItem(dataKey, JSON.stringify(savedInMemory)); } catch { /* e.g. restricted in-app storage */ }
}

function showResult() {
  if (view !== 'training' || !engine || engine.phase !== 'done') return;
  stopCamera();
  const summary = report(engine.results);
  save({ id: mode.id, time: Date.now(), accuracy: summary.accuracy, typical: summary.typical });
  $('result-mode').textContent = mode.name;
  const measure = (value, label, unit = '') => `<div class="metric"><strong>${value === null ? '—' : `${value}<small>${unit}</small>`}</strong><div>${label}</div></div>`;
  $('result-metrics').innerHTML = measure(summary.accuracy, '完成准确率', '%') + measure(summary.typical, '反应中位数', 'ms') + measure(summary.fastest, '最快一次', 'ms');
  const list = [['命中', 'hit'], ['正确不动', 'held'], ['抢早', 'early'], ['方向错误', 'wrong'], ['误判假信号', 'false-start'], ['超时', 'miss']];
  $('result-breakdown').innerHTML = list.filter(([, key]) => summary.counts[key] || key === 'hit').map(([label, key]) => `<span>${label} ${summary.counts[key]}</span>`).join('');
  show('result', 'result-title');
}

function showHistory() {
  stopCamera(); engine = null;
  const el = $('history-list');
  el.replaceChildren();
  const list = historyRows();
  if (!list.length) {
    const p = document.createElement('p'); p.className = 'empty-history'; p.textContent = '还没有训练记录。完成一局后，成绩会出现在这里。'; el.append(p);
  } else {
    const fmt = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    for (const row of list) {
      const card = document.createElement('article'); card.className = 'history-item';
      const detail = document.createElement('div'); const title = document.createElement('h2');
      title.textContent = byId.get(row.id).name;
      const date = document.createElement('p'); date.textContent = fmt.format(new Date(row.time)); detail.append(title, date);
      const n = document.createElement('span'); n.className = 'history-number'; n.textContent = `${row.accuracy}% · ${row.typical ?? '—'} ms`;
      card.append(detail, n); el.append(card);
    }
  }
  show('history', 'history-title');
}

$('quick-start').addEventListener('click', () => openMode(MODES[0]));
for (const id of ['home-link', 'back-home', 'result-home', 'history-home', 'cancel-session']) $(id).addEventListener('click', home);
for (const id of ['history-link', 'result-history']) $(id).addEventListener('click', showHistory);
$('camera-action').addEventListener('click', startCamera);
$('play-again').addEventListener('click', () => { if (mode) openMode(mode); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && view === 'training' && ['loading', 'align', 'playing'].includes(state)) pause('切离网页后，摄像头已关闭。点「继续训练」接着练。');
});
window.addEventListener('pagehide', () => {
  if (view === 'training' && ['loading', 'align', 'playing'].includes(state)) pause('摄像头已关闭。回到网页后可以继续训练。');
  else stopCamera();
});
