// Mini ARKit screen: settings → measure (sweep the floor line / phone against each wall / tap corners) → tidy plan → copy.
import { lookDir, elevation, floorPoint, ceilingPoint, ceilingHeight, toRoom, tidyShape, cornerAngles, wallsOf, toOutline, selfCrossing,
  fitLine, sweepProblem, linesToCorners, heading, undrift, wallsToShape, heightAbove, slopesOf, signedArea } from './geom.js';

const $ = (id) => document.getElementById(id);
const MAX_CORNERS = 12;
const NEAR_CM = 20;   // closer than this to the previous corner: ask for a second press
const FAR_CM = 600;   // farther than this from where you stand: not recorded (the crosshair is probably on a wall)
let pendingNear = null; // { x, y, kind, at } waiting for the second press
let crossWarned = false;

const state = {
  mode: 'sweep',     // 'sweep' (trace the floor line) | 'wall' (phone against each wall) | 'corner' (tap corners)
  sweeping: null,    // floor points of the sweep in progress, or null
  lines: [],         // sweep mode: one fitted line per wall, in any order
  touches: [],       // wall mode: { h: heading into the wall, t: time } in walking order
  close: null,       // wall mode: wall 1 touched again at the end { h, t }, to take the gyro drift out
  lengths: [],       // wall mode: typed length per touched wall (cm) or null
  eye: 120,          // phone height above the floor, cm
  ceiling: null,     // ceiling height, cm (typed or measured)
  corners: [],       // { x, y, kind: 'floor' | 'ceiling' } in world cm, in tapping order
  recent: [],        // last look directions, averaged on a tap to calm the hand shake
  look: null,
  tidy: true,
  locked: new Set(), // wall indexes (of the result) that keep their measured direction
  sensors: false,
};

function show(view) {
  for (const id of ['setup', 'measure', 'result']) $(id).hidden = id !== view;
}

// Show only the instructions and buttons of the chosen way of measuring.
function applyMode() {
  for (const m of ['sweep', 'wall', 'corner']) {
    document.querySelectorAll('.only-' + m).forEach((el) => { el.hidden = state.mode !== m; });
  }
  $('listTitle').textContent = state.mode === 'corner' ? '記録した角' : '記録した壁';
  $('lockHint').hidden = state.mode === 'wall';
  $('lenBox').hidden = state.mode !== 'wall';
}

// What has been recorded so far, whichever way of measuring.
function items() { return state.mode === 'sweep' ? state.lines : state.mode === 'wall' ? state.touches : state.corners; }
const unit = () => (state.mode === 'corner' ? '角' : '壁');

function readNumber(input) {
  const v = Number(String(input.value).trim());
  return input.value.trim() && Number.isFinite(v) && v > 0 ? v : null;
}

// ------------------------------------------------------------------------------------------- sensors

function onOrient(e) {
  if (e.alpha === null && e.beta === null) return;
  const f = lookDir(e.alpha, e.beta, e.gamma);
  state.look = f;
  state.recent.push(f);
  if (state.recent.length > 8) state.recent.shift();
  if (!state.sensors) { state.sensors = true; $('sensorNote').hidden = true; }
  if (state.sweeping) {
    const p = floorPoint(f, state.eye);
    if (p && Math.hypot(p.x, p.y) <= FAR_CM) state.sweeping.push(p);
  }
  updateReadout();
}

function steadyLook() {
  const list = state.recent.length ? state.recent : state.look ? [state.look] : [];
  if (!list.length) return null;
  const s = list.reduce((a, f) => ({ x: a.x + f.x, y: a.y + f.y, z: a.z + f.z }), { x: 0, y: 0, z: 0 });
  const len = Math.hypot(s.x, s.y, s.z) || 1;
  return { x: s.x / len, y: s.y / len, z: s.z / len };
}

async function startSensors() {
  const notes = [];
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') notes.push('向きと傾きのセンサーが許可されませんでした。');
    }
    window.addEventListener('deviceorientation', onOrient);
  } catch (e) { notes.push('向きと傾きのセンサーが使えません。'); }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    const v = $('video'); v.srcObject = stream; v.hidden = false;
    try { await v.play(); } catch (e) { /* muted autoplay */ }
  } catch (e) { notes.push('カメラが使えません（十字だけで測れます）。'); }
  if (state.sensors) notes.splice(0, notes.length, ...notes.filter((t) => !t.startsWith('向き')));
  $('sensorNote').textContent = notes.join(' ') || 'センサーを待っています。スマホを少し動かしてください。';
  $('sensorNote').hidden = state.sensors && !notes.length;
}

// ------------------------------------------------------------------------------------------- measuring

function cm(v) { return v >= 100 ? (v / 100).toFixed(2) + ' m' : Math.round(v) + ' cm'; }

function updateReadout() {
  const f = state.look;
  if (!f) return;
  const el = elevation(f);
  const fp = floorPoint(f, state.eye);
  const cp = state.ceiling ? ceilingPoint(f, state.eye, state.ceiling) : null;
  let text;
  if (fp) text = `床まで ${cm(Math.hypot(fp.x, fp.y))}（下向き ${Math.round(-el)}°）`;
  else if (cp) text = `天井の角まで ${cm(Math.hypot(cp.x, cp.y))}（上向き ${Math.round(el)}°）`;
  else text = el > 0 ? `上向き ${Math.round(el)}°` : `もっと下に向けてください（${Math.round(el)}°）`;
  if (state.mode === 'wall') text = Math.abs(el) <= UPRIGHT_DEG ? '壁に当てたら「この壁を記録」' : `スマホを立ててください（傾き ${Math.round(el)}°）`;
  if (state.sweeping) text = `なぞっています… ${state.sweeping.length}点`;
  $('readout').textContent = text;
  $('sweep').disabled = !state.sweeping && (!fp || state.lines.length >= MAX_CORNERS);
  $('touchWall').disabled = state.touches.length >= MAX_CORNERS;
  $('closeWall').disabled = state.touches.length < 3;
  $('addFloor').disabled = !fp || state.corners.length >= MAX_CORNERS;
  const last = state.corners[state.corners.length - 1];
  // 天井の角: the first press measures the ceiling height above the last corner; after that it records a corner
  $('addCeil').disabled = state.ceiling ? (!cp || state.corners.length >= MAX_CORNERS) : (!last || !(el > 2));
  $('addKnee').disabled = !last;
  $('addTop').disabled = !(last && last.knee) || !(el > 2);
  drawMini();
}

function lastFloor() {
  for (let i = state.corners.length - 1; i >= 0; i--) if (state.corners[i].kind === 'floor') return state.corners[i];
  return null;
}

function addCorner(kind) {
  const f = steadyLook();
  if (!f) return;
  const p = kind === 'floor' ? floorPoint(f, state.eye) : ceilingPoint(f, state.eye, state.ceiling);
  if (!p) return;
  const dist = Math.hypot(p.x, p.y);
  if (dist > FAR_CM) {
    say(`${cm(dist)} 先の点になったので記録しませんでした。十字が床の角に合っているか確かめてください。`, 'warn');
    return;
  }
  const prev = state.corners[state.corners.length - 1];
  const gap = prev ? Math.hypot(p.x - prev.x, p.y - prev.y) : Infinity;
  const confirmed = pendingNear && Date.now() - pendingNear.at < 5000;
  if (gap < NEAR_CM && !confirmed) {
    pendingNear = { at: Date.now() };
    say(`直前の角とほぼ同じ場所です（${Math.round(gap)} cm）。別の角なら、もう一度押してください。`, 'warn');
    return;
  }
  pendingNear = null;
  state.corners.push({ x: p.x, y: p.y, kind });
  crossWarned = false;
  say(`${state.corners.length}個目の角を記録しました`);
  updateCounts();
}

// ---- sweep mode: trace where a wall meets the floor
function toggleSweep() {
  if (!state.sweeping) {
    state.sweeping = [];
    $('sweep').textContent = 'ここまで（この壁を記録）';
    say('さかい目にそって、十字をゆっくり動かしてください。');
    updateReadout();
    return;
  }
  const line = fitLine(state.sweeping);
  state.sweeping = null;
  $('sweep').textContent = 'なぞり始める';
  const why = sweepProblem(line);
  if (why === 'short') say('なぞった長さが短すぎます。30cm以上、ゆっくりなぞってください。', 'warn');
  else if (why === 'wobbly') say('線がまっすぐになりませんでした。壁1つぶんだけを、もう一度なぞってください。', 'warn');
  else {
    state.lines.push(line);
    say(`${state.lines.length}個目の壁を記録しました（${cm(line.span)} ぶん）`);
  }
  updateCounts();
}

// The corners the swept walls give, or a message why not yet.
function sweepCorners() {
  const r = linesToCorners(state.lines);
  if (!r.error) return r;
  const names = (r.walls || []).map((i) => `${i + 1}個目`).join('と');
  const text = r.error === 'few' ? '壁を3つ以上なぞってください。'
    : `${names}の壁がとなりどうしになり、交わる所が決まりません。その間の壁をなぞり忘れていないか確かめてください。`;
  return { error: r.error, text };
}

// ---- wall mode: the phone's back flat against each wall
const UPRIGHT_DEG = 25;
function touchWall(closing) {
  const f = steadyLook();
  if (!f) { say('センサーを待っています。スマホを少し動かしてください。', 'warn'); return; }
  if (Math.abs(elevation(f)) > UPRIGHT_DEG) { say('スマホを立てて、背中を壁にぴったり付けてから押してください。', 'warn'); return; }
  const h = heading(f), now = Date.now();
  const turn = (a, b) => Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180);
  if (closing) {
    const d = turn(h, state.touches[0].h);
    if (d > 25) { say(`最初の壁と向きが ${Math.round(d)}° ちがいます。最初に当てた壁に当てているか確かめてください。`, 'warn'); return; }
    state.close = { h, t: now };
    say(`ずれを直しました（1周で約 ${Math.round(d)}°）`);
    updateCounts();
    return;
  }
  const prev = state.touches[state.touches.length - 1];
  const confirmed = pendingNear && now - pendingNear.at < 5000;
  if (prev && turn(h, prev.h) < 10 && !confirmed) {
    pendingNear = { at: now };
    say('直前の壁とほぼ同じ向きです。別の壁なら、もう一度押してください。', 'warn');
    return;
  }
  pendingNear = null;
  state.touches.push({ h, t: now });
  state.lengths.push(null);
  state.close = null; // a wall added after closing: close again at the end
  say(`${state.touches.length}個目の壁を記録しました`);
  updateCounts();
}

function wallHeadings() {
  const hs = state.touches.map((w) => w.h);
  return state.close ? undrift(hs, state.touches.map((w) => w.t), state.close.h, state.close.t).headings : hs;
}

// The big message under the camera.
function say(text, tone) {
  const el = $('toast');
  el.textContent = text;
  el.dataset.tone = tone || 'ok';
  el.hidden = false;
}

function measureCeiling() {
  const f = steadyLook(), c = state.corners[state.corners.length - 1];
  if (!f || !c) return;
  const h = ceilingHeight(f, state.eye, Math.hypot(c.x, c.y));
  if (!h || h <= state.eye || h > 600) { say('天井の高さがうまく測れませんでした。直前に押した角の真上を狙ってください。', 'warn'); return; }
  state.ceiling = Math.round(h);
  $('ceilingIn').value = String(state.ceiling);
  $('ceilNote').textContent = `天井の高さ：約 ${state.ceiling} cm`;
  say(`天井の高さを記録しました（約 ${state.ceiling} cm）`);
  updateCounts();
}

// 斜めの始まり: the line where the upright wall turns into a slanted one, above the last corner. It is a height on
// the wall, never a floor point, however low it is.
function addKnee() {
  const f = steadyLook(), c = state.corners[state.corners.length - 1];
  if (!f || !c) return;
  const h = heightAbove(f, state.eye, Math.hypot(c.x, c.y));
  const max = state.ceiling || 600;
  if (!(h >= 10) || h >= max) {
    say(h >= max ? '天井より高い所になりました。直前に押した角の真上にある折れ目を狙ってください。' : '床とほぼ同じ高さになりました。直前に押した角の真上にある折れ目を狙ってください。', 'warn');
    return;
  }
  c.knee = Math.round(h); delete c.top;
  say(`${state.corners.length}個目の角に、斜めの始まりを記録しました（床から ${c.knee} cm）`);
  updateCounts();
}

// 斜めの終わり: where the slanted part meets the flat ceiling.
function addTop() {
  const f = steadyLook(), c = state.corners[state.corners.length - 1];
  if (!f || !c || !c.knee) return;
  if (!state.ceiling) { say('先に天井の高さが必要です。斜めでない壁の角で「天井の角」を押すか、最初の画面で数字を入れてください。', 'warn'); return; }
  const p = ceilingPoint(f, state.eye, state.ceiling);
  if (!p || Math.hypot(p.x, p.y) > FAR_CM) { say('うまく測れませんでした。斜めの壁が平らな天井とぶつかる所を狙ってください。', 'warn'); return; }
  c.top = { x: p.x, y: p.y };
  say(`${state.corners.length}個目の角に、斜めの終わりを記録しました`);
  updateCounts();
}

// The slanted ceilings, with the wall each belongs to as an index of the result's outline.
function roomSlopes() {
  if (state.mode !== 'corner') return [];
  const n = state.corners.length;
  const reversed = signedArea(state.corners.map((p) => ({ x: p.x, z: -p.y }))) < 0; // as toRoom turns the list round
  return slopesOf(state.corners, state.ceiling).map((s) => ({
    ...s,
    wall: s.from === null ? null : reversed ? n - 1 - s.to : s.from,
    at: reversed ? n - 1 - s.corner : s.corner,
  }));
}

function updateCounts() {
  const n = items().length;
  $('count').textContent = `${unit()} ${n} / ${MAX_CORNERS}`;
  $('undo').disabled = n === 0;
  $('finish').disabled = n < 3;
  $('closeWall').textContent = state.close ? '最初の壁に当て直す（ずれを直しました）' : '最初の壁に当て直す（ずれを直す）';
  renderList();
  updateReadout();
  drawMini();
}

// What was recorded so far, newest first, each with a delete button.
function renderList() {
  const ul = $('cornerList');
  ul.textContent = '';
  const list = items();
  list.forEach((c, i) => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    if (state.mode === 'sweep') label.textContent = `${i + 1}個目の壁（${cm(c.span)} ぶん・${cm(Math.hypot(c.cx, c.cy))}先）`;
    else if (state.mode === 'wall') label.textContent = `${i + 1}個目の壁`;
    else label.textContent = `${i + 1}個目（${c.kind === 'floor' ? '床' : '天井'}の角・${cm(Math.hypot(c.x, c.y))}先）` + (c.knee ? `＋斜めの始まり ${c.knee} cm${c.top ? '・終わり' : ''}` : '');
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'sub del'; del.textContent = '消す';
    del.addEventListener('click', () => {
      removeAt(i);
      say(`${i + 1}個目の${unit()}を消しました`);
      updateCounts();
    });
    li.append(label, del);
    ul.prepend(li);
  });
  $('listBox').hidden = list.length === 0;
}

function removeAt(i) {
  items().splice(i, 1); pendingNear = null; crossWarned = false;
  if (state.mode === 'wall') { state.lengths.splice(i, 1); state.close = null; }
}

// Small live plan: you in the middle, the corners so far, and where the crosshair points.
function drawMini() {
  const cv = $('mini'); const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  if (state.mode === 'wall') { drawMiniWalls(ctx, W, H); return; }
  let pts = state.corners.map((c) => ({ x: c.x, y: c.y }));
  let segs = [];
  if (state.mode === 'sweep') {
    segs = state.lines.map((l) => [{ x: l.cx - l.dx * l.span / 2, y: l.cy - l.dy * l.span / 2 }, { x: l.cx + l.dx * l.span / 2, y: l.cy + l.dy * l.span / 2 }]);
    const r = linesToCorners(state.lines);
    pts = r.error ? [] : [...r.points, r.points[0]];
  }
  let aim = null;
  if (state.look) aim = floorPoint(state.look, state.eye) || (state.ceiling && ceilingPoint(state.look, state.eye, state.ceiling));
  const all = [...pts, ...segs.flat(), { x: 0, y: 0 }, ...(aim ? [aim] : [])];
  const r = Math.max(150, ...all.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
  const s = (Math.min(W, H) / 2 - 12) / r;
  const X = (p) => W / 2 + p.x * s, Y = (p) => H / 2 - p.y * s;
  const css = getComputedStyle(document.documentElement);
  ctx.lineWidth = 2;
  ctx.strokeStyle = css.getPropertyValue('--accent');
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(X(p), Y(p)) : ctx.moveTo(X(p), Y(p))));
  ctx.stroke();
  ctx.lineWidth = 5;
  segs.forEach(([a, b]) => { ctx.beginPath(); ctx.moveTo(X(a), Y(a)); ctx.lineTo(X(b), Y(b)); ctx.stroke(); });
  if (state.sweeping) { ctx.fillStyle = '#ff3b30'; state.sweeping.forEach((p) => ctx.fillRect(X(p) - 1, Y(p) - 1, 2, 2)); }
  ctx.fillStyle = css.getPropertyValue('--accent');
  pts.forEach((p) => { ctx.beginPath(); ctx.arc(X(p), Y(p), 4, 0, 7); ctx.fill(); });
  ctx.fillStyle = css.getPropertyValue('--fg');
  ctx.beginPath(); ctx.arc(W / 2, H / 2, 5, 0, 7); ctx.fill();
  if (aim) {
    ctx.strokeStyle = '#ff3b30'; ctx.beginPath(); ctx.arc(X(aim), Y(aim), 6, 0, 7); ctx.stroke();
  }
}

// Wall mode: the shape so far (lengths not typed yet are a guess), with each wall's number.
function drawMiniWalls(ctx, W, H) {
  const r = state.touches.length >= 3 ? wallsToShape(wallHeadings(), state.lengths) : null;
  if (!r || !r.ok) return;
  const ext = Math.max(...r.points.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z))));
  const s = (Math.min(W, H) / 2 - 22) / ext;
  const X = (p) => W / 2 + p.x * s, Y = (p) => H / 2 + p.z * s;
  const css = getComputedStyle(document.documentElement);
  ctx.lineWidth = 3; ctx.strokeStyle = css.getPropertyValue('--accent');
  ctx.beginPath(); r.points.forEach((p, i) => (i ? ctx.lineTo(X(p), Y(p)) : ctx.moveTo(X(p), Y(p)))); ctx.closePath(); ctx.stroke();
  ctx.fillStyle = css.getPropertyValue('--fg'); ctx.font = 'bold 13px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  wallsOf(r.points).forEach((w) => {
    const nx = -(w.b.z - w.a.z) / w.length, nz = (w.b.x - w.a.x) / w.length;
    ctx.fillText(String(r.wallIds[w.i] + 1), X({ x: (w.a.x + w.b.x) / 2 }) - nx * 11, Y({ z: (w.a.z + w.b.z) / 2 }) - nz * 11);
  });
}

// ------------------------------------------------------------------------------------------- result

const WALL_ERRORS = {
  open: '長さを入れていない壁どうしが平行なので、形が決まりません。そのうち1つの長さを入れてください。',
  lengths: '入れた長さでは部屋の形になりません。数字と、壁の番号を確かめてください。',
  order: '壁の向きが1周になっていません。となりの壁へ順番に、全部の壁に当てたか確かめてください。',
};

function result() {
  if (state.mode === 'wall') {
    const hs = wallHeadings(), opts = { tol: state.tidy ? undefined : 0 };
    let r = wallsToShape(hs, state.lengths, opts), error = null;
    if (!r.ok) { error = WALL_ERRORS[r.error] || WALL_ERRORS.lengths; r = wallsToShape(hs, state.lengths.map(() => null), opts); }
    if (!r.ok) return { raw: [], shown: [], notes: [], error: error || WALL_ERRORS.order, wall: true };
    return { raw: r.points, shown: r.points, notes: r.notes, wallIds: r.wallIds, solved: r.lengths, error, wall: true };
  }
  const raw = toRoom(state.corners);
  if (!state.tidy) {
    const t = tidyShape(raw, { tol: 0 }); // same turn and centre, no tidying
    return { raw: t.points, shown: t.points, notes: [] };
  }
  const plain = tidyShape(raw, { tol: 0 });
  const t = tidyShape(raw, { locked: [...state.locked] });
  return { raw: plain.points, shown: t.points, notes: t.notes };
}

let lastResult = null;

function drawResult() {
  const r = lastResult = result();
  const cv = $('plan'); const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const cssW = cv.clientWidth || 320;
  cv.width = cssW * dpr; cv.height = cssW * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = cssW, H = cssW;
  ctx.clearRect(0, 0, W, H);
  if (!r.shown.length) { $('tidyNote').textContent = r.error; $('json').value = ''; $('copy').disabled = true; return; }
  $('copy').disabled = !!r.error;
  const all = [...r.raw, ...r.shown];
  const ext = Math.max(100, ...all.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z))));
  const s = (W / 2 - 40) / ext;
  const X = (p) => W / 2 + p.x * s, Y = (p) => H / 2 + p.z * s;
  r.view = { X, Y, s };
  const css = getComputedStyle(document.documentElement);
  const color = (n) => css.getPropertyValue(n).trim();

  const path = (pts) => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(X(p), Y(p)) : ctx.moveTo(X(p), Y(p)))); ctx.closePath(); };
  if (state.tidy && !r.wall) {
    ctx.setLineDash([5, 5]); ctx.lineWidth = 1.5; ctx.strokeStyle = color('--muted');
    path(r.raw); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.fillStyle = color('--fill');
  path(r.shown); ctx.fill();
  const walls = wallsOf(r.shown);
  ctx.lineWidth = 3;
  walls.forEach((w) => {
    ctx.strokeStyle = state.locked.has(w.i) ? color('--warn') : color('--accent');
    ctx.setLineDash(state.locked.has(w.i) ? [8, 5] : []);
    ctx.beginPath(); ctx.moveTo(X(w.a), Y(w.a)); ctx.lineTo(X(w.b), Y(w.b)); ctx.stroke();
  });
  ctx.setLineDash([]);
  ctx.font = '12px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  // wall lengths (about), outside the room
  walls.forEach((w) => {
    const mx = (w.a.x + w.b.x) / 2, mz = (w.a.z + w.b.z) / 2;
    const nx = -(w.b.z - w.a.z) / w.length, nz = (w.b.x - w.a.x) / w.length; // points into the room
    ctx.fillStyle = color('--fg');
    let text = '約' + cm(w.length);
    if (r.wall) { const id = r.wallIds[w.i]; text = `${id + 1}：` + (state.lengths[id] && !r.error ? cm(w.length) : '約' + cm(w.length)); }
    ctx.fillText(text, X({ x: mx, z: mz }) - nx * 18, Y({ x: mx, z: mz }) - nz * 18);
  });
  // corner angles, inside the room
  const angles = cornerAngles(r.shown);
  r.shown.forEach((p, i) => {
    const prev = r.shown[(i - 1 + r.shown.length) % r.shown.length], next = r.shown[(i + 1) % r.shown.length];
    const bx = (prev.x + next.x) / 2 - p.x, bz = (prev.z + next.z) / 2 - p.z; const bl = Math.hypot(bx, bz) || 1;
    const inward = angles[i] > 180 ? -1 : 1;
    ctx.fillStyle = color('--accent');
    ctx.fillText(Math.round(angles[i]) + '°', X(p) + inward * bx / bl * 22, Y(p) + inward * bz / bl * 22);
  });

  // slanted ceilings: a dashed line where each slant ends, and a line of text per slant
  const ids = 'abcdefghijkl';
  const slopes = r.wall ? [] : roomSlopes();
  const ul = $('slopeList'); ul.textContent = '';
  slopes.forEach((sl) => {
    const li = document.createElement('li');
    if (sl.wall === null) {
      li.textContent = `角 ${ids[sl.at]}：斜めの始まり 床から ${sl.low} cm（「斜めの終わり」を押すと、幅と角度が出ます）`;
    } else {
      const w = walls[sl.wall];
      li.textContent = `壁 ${ids[w.i]}–${ids[(w.i + 1) % walls.length]}：壁ぎわの高さ ${sl.low} cm、斜めの幅 約${Math.round(sl.run)} cm` + (sl.angle ? `、角度 約${Math.round(sl.angle)}°` : '');
      const nx = -(w.b.z - w.a.z) / w.length, nz = (w.b.x - w.a.x) / w.length;
      ctx.setLineDash([3, 4]); ctx.lineWidth = 2; ctx.strokeStyle = color('--warn');
      ctx.beginPath(); ctx.moveTo(X(w.a) + nx * sl.run * s, Y(w.a) + nz * sl.run * s); ctx.lineTo(X(w.b) + nx * sl.run * s, Y(w.b) + nz * sl.run * s); ctx.stroke();
      ctx.setLineDash([]);
    }
    ul.append(li);
  });
  $('slopeBox').hidden = slopes.length === 0;
  r.shown.forEach((p, i) => { if (!r.wall) { ctx.fillStyle = color('--muted'); ctx.fillText(ids[i], X(p) + Math.sign(p.x || 1) * 11, Y(p) + Math.sign(p.z || 1) * 11); } });

  const notes = [];
  if (r.error) notes.push(r.error + '（図は、長さを入れる前の仮の形です）');
  if (r.notes.includes('adjusted')) notes.push('入れた長さだけでは形がぴったり閉じないので、全部の壁を少しずつ直しています。');
  if (r.wall && state.close === null) notes.push('最初の壁に当て直していないので、センサーのずれは直していません。');
  if (r.notes.includes('failed')) notes.push('形をそろえるとおかしな形になるので、測ったままの形にしています。');
  if (r.notes.includes('straight')) notes.push('ほぼまっすぐの壁をそろえました。');
  if (r.notes.includes('parallel')) notes.push('ほぼ平行の壁を平行にしました。');
  if (r.notes.includes('symmetric')) notes.push('左右対称の台形にしました。');
  if (state.locked.size) notes.push('赤い点線の壁は、そろえずに測ったままの向きです。');
  $('tidyNote').textContent = notes.join(' ') || (state.tidy ? 'そろえる所はありませんでした。' : '測ったままの形です（点線なし）。');
  if (r.error) { $('json').value = ''; return; }

  const data = { app: '3D storage', kind: 'room-shape', outline: toOutline(r.shown), height: state.ceiling || null, eye: state.eye };
  const done = slopes.filter((sl) => sl.wall !== null);
  if (done.length) data.slopes = done.map((sl) => ({ wall: sl.wall, low: sl.low, run: Math.round(sl.run), angle: sl.angle ? Math.round(sl.angle) : null }));
  $('json').value = JSON.stringify(data);
}

function pickWall(ev) {
  const r = lastResult; if (!r || !r.view || !state.tidy || r.wall) return;
  const rect = $('plan').getBoundingClientRect();
  const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
  let best = null;
  wallsOf(r.shown).forEach((w) => {
    const ax = r.view.X(w.a), ay = r.view.Y(w.a), bx = r.view.X(w.b), by = r.view.Y(w.b);
    const dx = bx - ax, dy = by - ay; const L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
    const d = Math.hypot(ax + t * dx - px, ay + t * dy - py);
    if (d < 24 && (!best || d < best.d)) best = { d, i: w.i };
  });
  if (!best) return;
  if (state.locked.has(best.i)) state.locked.delete(best.i); else state.locked.add(best.i);
  drawResult();
}

// Wall mode: one length field per touched wall.
function renderLengths() {
  const box = $('lenList');
  box.textContent = '';
  if (state.mode !== 'wall') return;
  state.touches.forEach((w, i) => {
    const label = document.createElement('label');
    label.textContent = `壁${i + 1}`;
    const input = document.createElement('input');
    input.type = 'number'; input.inputMode = 'decimal'; input.min = '5'; input.placeholder = '空なら計算';
    input.value = state.lengths[i] ? String(state.lengths[i]) : '';
    input.addEventListener('input', () => { state.lengths[i] = readNumber(input); drawResult(); });
    label.append(input);
    box.append(label);
  });
}

// ------------------------------------------------------------------------------------------- wiring

document.querySelectorAll('input[name="mode"]').forEach((el) => el.addEventListener('change', () => {
  if (el.checked) { state.mode = el.value; applyMode(); }
}));

$('start').addEventListener('click', () => {
  state.eye = readNumber($('eyeIn')) || 120;
  state.ceiling = readNumber($('ceilingIn'));
  if (state.ceiling && state.ceiling <= state.eye) state.ceiling = null;
  $('ceilNote').textContent = state.ceiling ? `天井の高さ：${state.ceiling} cm` : '天井の高さはまだです。';
  applyMode();
  show('measure');
  startSensors(); // the motion permission must be asked straight from this tap
  updateCounts();
});
$('sweep').addEventListener('click', toggleSweep);
$('touchWall').addEventListener('click', () => touchWall(false));
$('closeWall').addEventListener('click', () => touchWall(true));
$('addFloor').addEventListener('click', () => addCorner('floor'));
$('addCeil').addEventListener('click', () => (state.ceiling ? addCorner('ceiling') : measureCeiling()));
$('addKnee').addEventListener('click', addKnee);
$('addTop').addEventListener('click', addTop);
$('undo').addEventListener('click', () => {
  const n = items().length;
  const last = state.mode === 'corner' ? state.corners[n - 1] : null;
  if (last && last.top) { delete last.top; say(`${n}個目の角の、斜めの終わりを消しました`); }
  else if (last && last.knee) { delete last.knee; say(`${n}個目の角の、斜めの始まりを消しました`); }
  else if (n) { removeAt(n - 1); say(`${n}個目の${unit()}を消しました`); }
  updateCounts();
});
$('finish').addEventListener('click', () => {
  if (state.sweeping) toggleSweep();
  if (state.mode === 'sweep') {
    const r = sweepCorners();
    if (r.error) { say(r.text, 'warn'); return; }
    state.corners = r.points.map((p) => ({ x: p.x, y: p.y, kind: 'floor' }));
  }
  if (state.mode === 'wall') { state.locked.clear(); renderLengths(); show('result'); drawResult(); return; }
  if (selfCrossing(toRoom(state.corners)) && !crossWarned) {
    crossWarned = true;
    say('壁が交差しています。角の順番がとんだか、まちがえた角があるかもしれません。一覧で消すか、このまま見るならもう一度「できた」を押してください。', 'warn');
    return;
  }
  state.locked.clear(); show('result'); drawResult();
});
$('back').addEventListener('click', () => { show('measure'); updateCounts(); });
$('restart').addEventListener('click', () => {
  state.corners = []; state.lines = []; state.touches = []; state.lengths = []; state.close = null; state.sweeping = null;
  state.locked.clear(); $('toast').hidden = true; show('measure'); updateCounts();
});
$('tidyIn').addEventListener('change', () => { state.tidy = $('tidyIn').checked; drawResult(); });
$('heightOut').addEventListener('change', () => { state.ceiling = readNumber($('heightOut')); drawResult(); });
$('plan').addEventListener('click', pickWall);
$('copy').addEventListener('click', () => {
  const text = $('json').value;
  navigator.clipboard.writeText(text).then(
    () => { $('copy').textContent = 'コピーしました'; setTimeout(() => { $('copy').textContent = '結果をコピー'; }, 2000); },
    () => { $('json').select(); $('copy').textContent = '下の文字を長押ししてコピーしてください'; },
  );
});
new MutationObserver(() => { if (!$('result').hidden) $('heightOut').value = state.ceiling ? String(state.ceiling) : ''; })
  .observe($('result'), { attributes: true, attributeFilter: ['hidden'] });
window.addEventListener('resize', () => { if (!$('result').hidden) drawResult(); });

applyMode();

// For checking on a computer without sensors: ?demo exposes the state so a test can feed orientation events.
if (new URLSearchParams(location.search).has('demo')) {
  window.miniArkit = { state, onOrient, drawResult, show };
}
