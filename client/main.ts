import type { ArenaView } from './arena-view';
import { createGameAudio } from './audio';
import { GameInput } from './input';
import { LocalMovement, OpponentMovement } from './online-movement';
import { PracticeSession } from './practice';
import { defaultSettings, GameUI, type UISettings } from './ui';
import { TICK_SECONDS, type ClientMessage, type ImpactEvent, type PlayerMotion, type PlayerView, type ServerMessage, type ShotEvent, type Snapshot } from '../shared/protocol';
import { sanitizeRangeTuning, type RangeTuning } from '../shared/range';
import { crouchAmount, RIFLE_RELOAD_MS } from '../shared/simulation';

type Session = { code: string; playerId: string; token: string };
type Entry = Extract<ClientMessage, { type: 'create' | 'join' | 'reconnect' }>;

const settingsKey = 'firefight-settings-v1';
const sessionKey = 'firefight-room-v1';
const practiceTuningKey = 'firefight-practice-tuning-v1';
const audio = createGameAudio();

function readStored<T>(storage: Storage, key: string): T | null {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function store(storage: Storage, key: string, value: unknown) {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable in some browser privacy modes.
  }
}

let session = readStored<Session>(window.sessionStorage, sessionKey);
const savedSettings = readStored<Partial<UISettings>>(window.localStorage, settingsKey);
let settings: UISettings = { ...defaultSettings, ...savedSettings };
const touchDevice = navigator.maxTouchPoints > 0 &&
  (matchMedia('(pointer: coarse)').matches || matchMedia('(hover: none)').matches);
let inferredTouch = touchDevice;
let touch = chooseTouch();
if (!savedSettings?.fps) settings.fps = touch ? 30 : 60;
if (!savedSettings?.quality) settings.quality = touch ? 'low' : 'high';

let view: ArenaView | null = null;
let socket: WebSocket | null = null;
let snapshot: Snapshot | null = null;
let local: PlayerView | null = null;
let opponent: PlayerView | null = null;
let localMovement: LocalMovement | null = null;
let opponentMovement: OpponentMovement | null = null;
let practicePrevious: PlayerMotion | null = null;
let seq = 0;
let entry: Entry | null = null;
let opening = false;
let reconnectUntil = 0;
let retryTimer = 0;
let menuOpen = false;
let wasLocked = false;
let onlineReloadEnd: number | null = null;
let practice: PracticeSession | null = null;
let practicePanelOpen = false;
let practiceTuning = sanitizeRangeTuning(readStored<Partial<RangeTuning>>(window.localStorage, practiceTuningKey));

const ui = new GameUI({
  create: () => enter({ type: 'create' }),
  join: (code) => enter({ type: 'join', code: code.trim().toUpperCase() }),
  setTargetScore: (targetScore) => send({ type: 'setTargetScore', targetScore }),
  ready: () => send({ type: 'ready', ready: !local?.ready, targetScore: snapshot?.targetScore }),
  leave: () => practice ? leavePractice() : closeRoom(true),
  reload: () => input.reload(),
  crouch: () => input.toggleCrouch(),
  weapon: (weapon) => input.switchWeapon(weapon),
  menu: (open) => setMenu(open),
  settings: applySettings,
  practice: () => enterPractice(),
  practicePanel: (open) => setPracticePanel(open),
  practiceTuning: (tuning) => applyPracticeTuning(tuning),
  resetPractice: () => resetPractice(),
}, import.meta.env.VITE_PRACTICE_ONLY === 'true');
const input = new GameInput(ui, () => setMenu(true), sendTriggerChange);
input.touch = touch;
input.sensitivity = settings.sensitivity;
ui.setSettings(settings);
ui.setPracticeTuning(practiceTuning);

function chooseTouch() {
  return settings.mode === 'touch' || (settings.mode === 'auto' && inferredTouch);
}

function applySettings(value: UISettings) {
  const touchBefore = touch;
  settings = { ...value };
  touch = chooseTouch();
  if (touchBefore !== touch) releasePointer();
  input.touch = touch;
  input.sensitivity = settings.sensitivity;
  view?.setQuality(settings.quality);
  store(window.localStorage, settingsKey, settings);
  ui.setSettings(settings);
  paintUI();
}

function inferFromInput(touchInput: boolean) {
  if (settings.mode !== 'auto' || practice || snapshot?.phase === 'playing' || snapshot?.phase === 'countdown') return;
  inferredTouch = touchInput;
  const updated = chooseTouch();
  if (touch === updated) return;
  touch = updated;
  input.touch = touch;
  input.clear();
  paintUI();
}

window.addEventListener('pointerdown', (event) => {
  audio.unlock();
  if (event.pointerType === 'touch' || event.pointerType === 'mouse') inferFromInput(event.pointerType === 'touch');
}, { capture: true, passive: true });
window.addEventListener('keydown', (event) => {
  if (event.repeat) return;
  if (event.code === 'Escape' && practicePanelOpen) {
    event.preventDefault();
    setPracticePanel(false);
    return;
  }
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  if (event.code === 'KeyT' && practice) {
    event.preventDefault();
    setPracticePanel(!practicePanelOpen);
    return;
  }
  inferFromInput(false);
});

async function ensureView() {
  if (view) return true;
  try {
    const { ArenaView } = await import('./arena-view');
    view = new ArenaView(ui.canvas, touchDevice);
    view.setQuality(settings.quality);
    return true;
  } catch (error) {
    console.error(error);
    ui.setNotice('无法启动 3D 画面。请使用支持 WebGL 2 的浏览器，并检查硬件加速。');
    return false;
  }
}

function releasePointer() {
  if (document.pointerLockElement === ui.canvas) document.exitPointerLock?.();
  input.clear();
}

function setMenu(open: boolean) {
  menuOpen = open;
  if (open) releasePointer();
  ui.setMenu(open);
  paintUI();
}

function isPlaying() {
  return Boolean(practice || (snapshot?.phase === 'playing' && !reconnectUntil));
}

document.addEventListener('pointerlockchange', () => {
  const locked = document.pointerLockElement === ui.canvas;
  if (locked && !input.enabled) {
    releasePointer();
    return;
  }
  if (wasLocked && !locked && isPlaying() && !menuOpen && !practicePanelOpen && !touch) {
    setMenu(true);
  }
  wasLocked = locked;
  paintUI();
});

function paintUI() {
  const phase = practice ? 'practice' : reconnectUntil ? 'paused' : snapshot?.phase ?? 'home';
  const player = practice?.player ?? local;
  const remaining = Math.ceil((snapshot?.remainingMs ?? 0) / 1000);
  const status = reconnectUntil ? '连接中断，正在重连…'
    : phase === 'paused' ? '对手暂时离线，等待重连'
    : phase === 'roundEnd' ? snapshot?.roundWinner
      ? snapshot.roundWinner === session?.playerId ? '回合获胜' : '回合失利'
      : '本回合平局'
    : undefined;
  input.enabled = isPlaying() && !menuOpen && !practicePanelOpen;

  ui.render({
    phase, code: session?.code, players: snapshot?.players.length ?? 0, mobile: touch, busy: opening,
    isHost: local !== null && local.id === snapshot?.hostId, targetScore: snapshot?.targetScore,
    isReady: local?.ready, otherReady: opponent?.ready, countdown: remaining, time: remaining,
    round: snapshot?.round, score: local?.score, opponentScore: opponent?.score,
    health: player?.hp, ammo: player?.ammo, reserve: player?.reserve, weapon: player?.weapon,
    status, winner: snapshot?.winner ? snapshot.winner === session?.playerId : null,
    practiceStats: practice?.stats,
  });
}

async function enterPractice() {
  if (opening || session || practice) return;
  opening = true;
  ui.setNotice('');
  paintUI();
  if (await ensureView()) {
    view?.setRange(true);
    view?.setRecoilScale(practiceTuning.recoil);
    practice = new PracticeSession(practiceTuning);
    practicePrevious = null;
    const player = practice.player;
    input.reset(player.yaw, player.pitch, player.weapon);
    ui.setPracticeTuning(practiceTuning);
    setMenu(false);
  }
  opening = false;
  paintUI();
  if (practice && navigator.userActivation?.isActive) input.lockPointer();
}

function leavePractice() {
  practice = null;
  practicePrevious = null;
  releasePointer();
  view?.setRange(false);
  setPracticePanel(false);
  setMenu(false);
  ui.setNotice('');
}

function setPracticePanel(open: boolean) {
  practicePanelOpen = open && Boolean(practice);
  if (practicePanelOpen) {
    menuOpen = false;
    ui.setMenu(false);
    releasePointer();
  }
  ui.setPracticePanel(practicePanelOpen);
  paintUI();
}

function applyPracticeTuning(value: RangeTuning) {
  if (!practice) return;
  practiceTuning = sanitizeRangeTuning(value);
  practice.setTuning(practiceTuning);
  view?.setRecoilScale(practiceTuning.recoil);
  store(window.localStorage, practiceTuningKey, practiceTuning);
  ui.setPracticeTuning(practiceTuning);
  paintUI();
}

function resetPractice() {
  if (!practice) return;
  practice.reset();
  practicePrevious = null;
  const player = practice.player;
  input.reset(player.yaw, player.pitch, player.weapon);
  view?.resetEffects();
  paintUI();
}

function send(message: ClientMessage) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

async function enter(message: Entry) {
  if (opening || session || practice) return;
  opening = true;
  ui.setNotice('');
  paintUI();
  if (await ensureView()) connect(message);
  else {
    opening = false;
    paintUI();
  }
}

function connect(message: Entry) {
  window.clearTimeout(retryTimer);
  entry = message;
  opening = true;
  const url = new URL('ws', new URL(import.meta.env.BASE_URL, location.href));
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(url);
  socket = connection;
  paintUI();

  const timeout = window.setTimeout(() => {
    if (socket === connection && opening) connection.close();
  }, 30000);

  connection.addEventListener('open', () => {
    if (socket === connection) send(message);
  });
  connection.addEventListener('message', (event) => {
    if (socket !== connection || typeof event.data !== 'string') return;
    let received: ServerMessage;
    try {
      received = JSON.parse(event.data) as ServerMessage;
    } catch {
      return;
    }
    if (received.type === 'joined' || received.type === 'error') window.clearTimeout(timeout);
    receive(received);
  });
  connection.addEventListener('close', () => {
    window.clearTimeout(timeout);
    if (socket !== connection) return;
    socket = null;
    opening = false;
    if (!session) {
      entry = null;
      paintUI();
      ui.setNotice('连接失败。请确认服务器已启动，并使用同一个网页地址。');
      return;
    }
    if (!reconnectUntil) reconnectUntil = performance.now() + 20_000;
    setMenu(false);
    paintUI();
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (!session || performance.now() >= reconnectUntil) {
    closeRoom(false);
    ui.setNotice('重连超时，已返回大厅。');
    return;
  }
  const { code, token } = session;
  retryTimer = window.setTimeout(() => connect({ type: 'reconnect', code, token }), 750);
}

function closeRoom(notify: boolean) {
  window.clearTimeout(retryTimer);
  if (notify) send({ type: 'leave' });
  const previous = socket;
  socket = null;
  previous?.close();
  session = null;
  snapshot = null;
  local = null;
  opponent = null;
  localMovement = null;
  opponentMovement = null;
  onlineReloadEnd = null;
  seq = 0;
  reconnectUntil = 0;
  opening = false;
  entry = null;
  releasePointer();
  store(window.sessionStorage, sessionKey, null);
  setMenu(false);
  view?.resetEffects();
  ui.setNotice('');
  paintUI();
}

function receive(message: ServerMessage) {
  switch (message.type) {
    case 'joined':
      session = { code: message.code, playerId: message.playerId, token: message.token };
      store(window.sessionStorage, sessionKey, session);
      reconnectUntil = 0;
      opening = false;
      entry = null;
      localMovement = null;
      opponentMovement = null;
      ui.setNotice('');
      paintUI();
      return;
    case 'error': {
      if (entry) closeRoom(false);
      ui.setNotice(message.message);
      return;
    }
    case 'snapshot':
      applySnapshot(message);
      return;
    case 'shot':
      if (message.roundId !== snapshot?.roundId) return;
      showShot(message, message.playerId === session?.playerId, performance.now());
      return;
    case 'impact':
      if (message.roundId !== snapshot?.roundId) return;
      showImpact(message, message.playerId === session?.playerId);
  }
}

function showShot(event: ShotEvent, isLocal: boolean, now: number) {
  audio.shot(event.weapon, isLocal);
  if (isLocal) view?.cueLocalFire(event.weapon, now);
  view?.shot(event, isLocal, now);
}

function showImpact(event: ImpactEvent, isLocal: boolean) {
  view?.impact(event, practice?.timeMs);
  if (event.targetId && isLocal) {
    ui.setHit();
    audio.hit();
  }
}

function applySnapshot(state: Snapshot) {
  const previous = snapshot;
  if (previous && previous.targetScore !== state.targetScore && local?.ready) {
    ui.setNotice(`已改为 ${state.targetScore} 分制，请重新准备`);
  }
  snapshot = state;
  local = state.players.find((player) => player.id === session?.playerId) ?? null;
  opponent = state.players.find((player) => player.id !== session?.playerId) ?? null;
  const newRound = state.roundId !== previous?.roundId;
  const resetMovement = newRound || state.phase !== 'playing' || previous?.phase !== 'playing';
  if (local) {
    seq = Math.max(seq, local.ack);
    if (newRound || !localMovement) {
      input.reset(local.yaw, local.pitch, local.weapon);
      view?.resetEffects();
    }
    if (resetMovement || !localMovement) localMovement = new LocalMovement(local);
    else localMovement.reconcile(local);
  } else {
    localMovement = null;
  }
  if (resetMovement || !opponent) opponentMovement = null;
  if (state.phase === 'playing' && opponent) {
    opponentMovement ??= new OpponentMovement();
    const time = state.tick === undefined ? -state.remainingMs : state.tick * TICK_SECONDS * 1000;
    opponentMovement.record(opponent, time, performance.now());
  }
  if (state.projectiles) view?.syncProjectiles(state.projectiles, state.phase === 'playing');
  if (!local?.reloading || state.phase !== 'playing' || localMovement?.switchingToKnife) {
    onlineReloadEnd = null;
  } else if (newRound || onlineReloadEnd === null) {
    onlineReloadEnd = performance.now() + (local.reloadRemainingMs ?? RIFLE_RELOAD_MS);
  }
  if (previous?.phase === 'playing' && state.phase !== 'playing') input.clear();
  if (previous?.phase !== state.phase && (state.phase === 'result' || state.phase === 'paused' || state.phase === 'waiting')) {
    releasePointer();
  }
  if (state.phase === 'result' && menuOpen) setMenu(false);
  paintUI();
  if (state.phase === 'playing' && previous?.phase !== 'playing' && navigator.userActivation?.isActive) {
    input.lockPointer();
  }
}

function sendTriggerChange() {
  if (practice || snapshot?.phase !== 'playing' || reconnectUntil || !local) return;
  // Send the aim at the instant of the press or release. Only fixed updates predict movement.
  send({ type: 'input', input: input.sample(++seq, snapshot.roundId, 'trigger') });
}

function fixedUpdate() {
  if (practice) {
    practicePrevious = null;
    if (!practicePanelOpen && !menuOpen) stepPractice(practice);
    return;
  }
  if (snapshot?.phase !== 'playing' || reconnectUntil || !localMovement) return;
  const command = input.sample(++seq, snapshot.roundId);
  if (!send({ type: 'input', input: command })) return;
  if (command.weapon === 'knife') onlineReloadEnd = null;
  localMovement.step(command);
}

function stepPractice(current: PracticeSession) {
  practicePrevious = { ...current.player };
  const { ammo, weapon, reloading } = current.player;
  const events = current.step(input.sample(++seq, 0));
  for (const event of events) {
    if (event.type === 'shot') {
      showShot(event, true, current.timeMs);
    } else {
      showImpact(event, true);
    }
  }
  if (events.length || ammo !== current.player.ammo || weapon !== current.player.weapon || reloading !== current.player.reloading) {
    paintUI();
  }
}

let previousFrame = performance.now();
let lastRender = previousFrame;
let nextRender = previousFrame;
let accumulator = 0;

function frame(now: number) {
  const dt = Math.min((now - previousFrame) / 1000, 0.12);
  previousFrame = now;
  accumulator = Math.min(accumulator + dt, 0.14);
  while (accumulator >= TICK_SECONDS) {
    fixedUpdate();
    accumulator -= TICK_SECONDS;
  }

  if (view && (practice || (snapshot && snapshot.phase !== 'waiting')) && now >= nextRender - 0.5) {
    const interval = 1000 / (settings.fps || 60);
    const elapsed = Math.min((now - lastRender) / 1000, 0.15);
    nextRender = Math.max(now - interval, nextRender) + interval;
    lastRender = now;
    const player = practice?.player ?? local;
    const motion = practice?.player ?? localMovement?.current;
    let renderedLocal = player;
    if (player && motion) {
      // Draw between completed simulation steps while applying view input immediately.
      const previous = (practice ? practicePrevious : localMovement?.previous) ?? motion;
      const fraction = reconnectUntil ? 1 : accumulator / TICK_SECONDS;
      const previousCrouch = crouchAmount(previous);
      renderedLocal = {
        ...player, crouching: motion.crouching,
        crouchAmount: previousCrouch + (crouchAmount(motion) - previousCrouch) * fraction,
        x: previous.x + (motion.x - previous.x) * fraction,
        z: previous.z + (motion.z - previous.z) * fraction,
        vx: previous.vx + (motion.vx - previous.vx) * fraction,
        vz: previous.vz + (motion.vz - previous.vz) * fraction,
        yaw: input.yaw, pitch: input.pitch,
        weapon: input.enabled ? input.weapon : player.weapon,
      };
    }
    const aimTime = practice ? practice.timeMs + (practicePanelOpen || menuOpen ? 0 : accumulator * 1000) : now;
    const reloadProgress = practice ? practice.reloadProgress(aimTime)
      : onlineReloadEnd === null || reconnectUntil ? null : 1 - (onlineReloadEnd - now) / RIFLE_RELOAD_MS;
    const remote = practice ? null : opponentMovement?.sample(now) ?? opponent;
    const aim = view.render(renderedLocal, remote, elapsed, aimTime, practice?.actors, reloadProgress);
    ui.setCrosshair(aim);
  }
  requestAnimationFrame(frame);
}

async function resumeSession() {
  if (!session) return;
  opening = true;
  paintUI();
  if (await ensureView()) {
    if (!session) return;
    reconnectUntil = performance.now() + 20_000;
    connect({ type: 'reconnect', code: session.code, token: session.token });
  } else {
    session = null;
    opening = false;
    store(window.sessionStorage, sessionKey, null);
    paintUI();
  }
}
paintUI();
void resumeSession();
requestAnimationFrame(frame);
