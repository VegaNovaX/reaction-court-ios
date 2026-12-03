export const MODES = Object.freeze([
  { id: 'flash', no: '01', glyph: 'flash', name: '基础反应', en: 'QUICK START', input: 'arm', deadline: 1800, color: '#e0fd72', intro: '信号一亮，立刻抬起任意一只手。', setup: '正对手机，让两侧肩膀和手腕都在画面里。双手自然下垂，抬过肩线才算出手。' },
  { id: 'choice', no: '02', glyph: 'split', name: '判断反应', en: 'READ & REACT', input: 'arm', deadline: 1650, color: '#9ac4ff', intro: '看方向出手，遇到禁止信号就不动。', setup: '正对手机，双手自然下垂。左箭头抬左手，右箭头抬右手；禁止信号出现时保持不动。' },
  { id: 'arena', no: '03', glyph: 'target', name: '电竞靶场', en: 'TARGET SWITCH', input: 'arm', deadline: 1250, color: '#c8b6ff', intro: '真靶只出现片刻，迅速出手；跳过假靶。', setup: '正对手机，双手自然下垂。真靶出现在哪一侧，就抬起同侧的手；出现叉形假靶不要动。' },
  { id: 'goal', no: '04', glyph: 'goal', name: '守门侧步', en: 'GOAL LINE', input: 'step', deadline: 1900, color: '#ffc985', intro: '看清射门方向，向对应一侧真的迈出一步。', setup: '把手机固定好，退到肩膀、双胯和双脚都能入镜。球往哪边走就往哪边侧迈一步，假射门不动。' },
]);

const finite = Number.isFinite;
const point = (points, index) => {
  const p = points?.[index];
  if (!p || !finite(p.x) || !finite(p.y)) return null;
  if ((p.visibility ?? 1) < 0.52 || (p.presence ?? 1) < 0.48) return null;
  if (p.x < 0.035 || p.x > 0.965 || p.y < 0.025 || p.y > 0.975) return null;
  return p;
};

export function readPose(points, input, aspect = 1) {
  const lShoulder = point(points, 11), rShoulder = point(points, 12);
  if (!lShoulder || !rShoulder) return null;
  const difference = lShoulder.x - rShoulder.x;
  const span = Math.abs(difference);
  if (span < 0.07 || span > 0.65 || Math.abs(lShoulder.y - rShoulder.y) > 0.2) return null;
  const base = { span, leftSign: Math.sign(difference), band: Math.max(0.016, span * aspect * 0.115) };
  if (input === 'step') {
    const lHip = point(points, 23), rHip = point(points, 24);
    const lFoot = point(points, 27), rFoot = point(points, 28);
    if (!lHip || !rHip || !lFoot || !rFoot) return null;
    if ((lFoot.y + rFoot.y - lShoulder.y - rShoulder.y) / 2 < 0.3) return null;
    return { ...base, center: (lHip.x + rHip.x) / 2, lFoot: lFoot.x, rFoot: rFoot.x };
  }
  const lWrist = point(points, 15), rWrist = point(points, 16);
  if (!lWrist || !rWrist) return null;
  return { ...base, lHand: lWrist.y - lShoulder.y, rHand: rWrist.y - rShoulder.y };
}

export function stance(pose, input, base) {
  if (!pose) return { neutral: false, gesture: null };
  if (input === 'arm') {
    const left = pose.lHand <= 0, right = pose.rHand <= 0;
    return { neutral: pose.lHand >= pose.band && pose.rHand >= pose.band,
      gesture: left && right ? 'both' : left ? 'left' : right ? 'right' : null };
  }
  if (!base) return { neutral: true, gesture: null };
  const center = (pose.center - base.center) * base.leftSign / base.span;
  const left = (pose.lFoot - base.lFoot) * base.leftSign / base.span;
  const right = (pose.rFoot - base.rFoot) * base.leftSign / base.span;
  return { neutral: Math.abs(center) < 0.21 && Math.abs(left) < 0.30 && Math.abs(right) < 0.30,
    gesture: center >= 0.16 && left >= 0.48 ? 'left' : center <= -0.16 && right <= -0.48 ? 'right' : null };
}

export class Align {
  constructor(input) { this.input = input; this.reset(); }
  reset() { this.frames = []; this.started = null; this.latest = null; }
  sample(pose, now) {
    const prev = this.latest;
    const stable = pose && (!prev || (pose.leftSign === prev.leftSign && Math.abs(pose.span - prev.span) < 0.08 &&
      (this.input !== 'step' || (Math.abs(pose.center - prev.center) + Math.abs(pose.lFoot - prev.lFoot) + Math.abs(pose.rFoot - prev.rFoot) < 0.084))));
    if (!stable || !stance(pose, this.input).neutral) { this.reset(); return { fill: 0, base: null }; }
    this.latest = pose;
    this.started ??= now;
    this.frames.push(pose);
    if (this.frames.length > 30) this.frames.shift();
    const fill = Math.min(1, (now - this.started) / 650, this.frames.length / 6);
    if (fill < 1) return { fill, base: null };
    const mid = (key) => median(this.frames.map((p) => p[key]));
    return { fill: 1, base: this.input === 'step' ? {
      leftSign: pose.leftSign, span: mid('span'), center: mid('center'), lFoot: mid('lFoot'), rFoot: mid('rFoot'),
    } : { leftSign: pose.leftSign } };
  }
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

export class Streak {
  constructor() { this.reset(); }
  reset() { this.label = null; this.first = null; this.last = null; this.sent = false; }
  take(gesture, at) {
    if (!gesture) { this.reset(); return null; }
    if (this.label !== gesture || this.last === null || at - this.last > 285 || at <= this.last) {
      this.label = gesture; this.first = at; this.last = at; this.sent = false; return null;
    }
    this.last = at;
    if (this.sent) return null;
    this.sent = true;
    return { gesture, at: this.first };
  }
}

export function buildDeck(mode, random = Math.random) {
  const deck = mode.id === 'flash' ? Array(12).fill('any') : [
    'left', 'left', 'left', 'left', 'left', 'right', 'right', 'right', 'right', 'right', 'hold', 'hold',
  ];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export class Trainer {
  constructor(mode, random = Math.random, deck = buildDeck(mode, random)) {
    this.mode = mode; this.random = random; this.deck = deck; this.results = [];
    this.phase = 'position'; this.neutralSince = null; this.lastGood = -Infinity;
    this.good = false; this.cueAt = null; this.beginAt = null; this.feedbackUntil = null;
  }
  get index() { return this.results.length; }
  get cue() { return this.deck[this.index]; }
  get last() { return this.results.at(-1); }
  interrupt() {
    this.neutralSince = null; this.lastGood = -Infinity; this.good = false;
    if (this.phase !== 'feedback' && this.phase !== 'done') {
      this.phase = 'position'; this.cueAt = null; this.beginAt = null;
    }
  }
  observe({ valid, neutral, action = null }, now) {
    if (!valid) { this.good = false; this.neutralSince = null; return; }
    if (now - this.lastGood > 440 && (this.phase === 'waiting' || this.phase === 'cue')) this.interrupt();
    this.good = true; this.lastGood = now;
    if (this.phase === 'position') this.neutralSince = neutral ? this.neutralSince ?? now : null;
    if (!action) return;
    if (this.phase === 'waiting') { this.score('early', null, now); return; }
    if (this.phase !== 'cue') return;
    const elapsed = action.at - this.cueAt;
    if (elapsed < 0) { this.score('early', null, now); return; }
    if (elapsed > this.mode.deadline) return;
    if (this.cue === 'hold') { this.score('false-start', null, now); return; }
    const correct = this.cue === 'any' || this.cue === action.gesture;
    this.score(correct ? 'hit' : 'wrong', correct ? Math.round(elapsed) : null, now);
  }
  tick(now) {
    if (this.phase === 'done') return;
    if (this.phase === 'feedback') {
      if (now < this.feedbackUntil) return;
      this.phase = this.index === this.deck.length ? 'done' : 'position';
      this.neutralSince = null;
      return;
    }
    if (now - this.lastGood > 400) { this.interrupt(); return; }
    if (!this.good) return;
    if (this.phase === 'position' && this.neutralSince !== null && now - this.neutralSince >= 250) {
      this.phase = 'waiting'; this.beginAt = now + 950 + this.random() * 1900;
    } else if (this.phase === 'waiting' && now >= this.beginAt) {
      this.phase = 'cue'; this.cueAt = now;
    } else if (this.phase === 'cue' && now >= this.cueAt + this.mode.deadline + 145) {
      this.score(this.cue === 'hold' ? 'held' : 'miss', null, now);
    }
  }
  score(code, ms, now) {
    this.results.push({ cue: this.cue, code, ms });
    this.phase = 'feedback'; this.cueAt = null; this.beginAt = null; this.feedbackUntil = now + 650;
    this.neutralSince = null;
  }
}

export function report(rows) {
  const times = rows.filter((row) => row.code === 'hit' && finite(row.ms)).map((row) => row.ms);
  const correct = rows.filter(({ code }) => code === 'held' || code === 'hit').length;
  const counts = Object.fromEntries(['hit', 'held', 'early', 'wrong', 'false-start', 'miss'].map((code) => [code, rows.filter((r) => r.code === code).length]));
  const mid = median(times);
  return { total: rows.length, correct, accuracy: rows.length ? Math.round(100 * correct / rows.length) : 0,
    typical: mid === null ? null : Math.round(mid), fastest: times.length ? Math.min(...times) : null, counts };
}
