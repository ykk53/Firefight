import './style.css';
import { TARGET_SCORES, type TargetScore, type Weapon } from '../shared/protocol';
import { defaultRangeTuning, rangeTuningFields, sanitizeRangeTuning, type RangeStats, type RangeTuning } from '../shared/range';
import { TouchLayoutEditor } from './touch-layout';

export interface UISettings {
  mode: 'auto' | 'keyboard' | 'touch';
  sensitivity: number;
  fps: number;
  quality: 'low' | 'high';
  crosshairColor: string;
  crosshairSize: number;
  crosshairThickness: number;
  crosshairGap: number;
  crosshairOpacity: number;
  crosshairOutline: boolean;
}

export const defaultSettings: UISettings = {
  mode: 'auto',
  sensitivity: 1,
  fps: 60,
  quality: 'high',
  crosshairColor: '#ffffff',
  crosshairSize: 7,
  crosshairThickness: 2,
  crosshairGap: 4,
  crosshairOpacity: 0.9,
  crosshairOutline: true,
};

export interface UIActions {
  create(): void;
  join(code: string): void;
  setTargetScore(score: TargetScore): void;
  ready(): void;
  leave(): void;
  reload(): void;
  crouch(): void;
  weapon(weapon?: Weapon): void;
  menu(open: boolean): void;
  settings(settings: UISettings): void;
  practice?(): void;
  practicePanel?(open: boolean): void;
  practiceTuning?(tuning: RangeTuning): void;
  resetPractice?(): void;
}

export interface UIModel {
  phase: 'home' | 'waiting' | 'countdown' | 'playing' | 'roundEnd' | 'result' | 'paused' | 'practice';
  code?: string;
  players?: number;
  isHost?: boolean;
  targetScore?: number;
  isReady?: boolean;
  otherReady?: boolean;
  countdown?: number;
  time?: number;
  round?: number;
  score?: number;
  opponentScore?: number;
  health?: number;
  ammo?: number;
  reserve?: number;
  weapon?: Weapon;
  mobile?: boolean;
  winner?: boolean | null;
  status?: string;
  ping?: number;
  busy?: boolean;
  practiceStats?: RangeStats;
}

const zoneLabels = { head: '头部', chest: '胸部', abdomen: '腹部', limbs: '四肢' };

function scoreSelector(id: string, label: string) {
  return `
    <div class="score-selector">
      <span>${label}</span>
      <div id="${id}-options" class="score-options" role="group" aria-label="${label}">
        ${TARGET_SCORES.map(score => `<button id="${id}-${score}" type="button" class="quiet-button">${score} 分制</button>`).join('')}
      </div>
      <strong id="${id}-value" aria-live="polite"></strong>
    </div>`;
}

function practiceFields(group: 'damage' | 'handling') {
  return rangeTuningFields.filter(({ key }) => key.startsWith('damage') === (group === 'damage')).map(({ key, label, min, max, step }) =>
    `<div class="settings-row"><label for="practice-${key}">${label}</label><input id="practice-${key}" name="${key}" type="number" inputmode="${step < 1 ? 'decimal' : 'numeric'}" min="${min}" max="${max}" step="${step}" /></div>`,
  ).join('');
}

const template = `
  <canvas id="game-canvas" aria-label="对战画面"></canvas>
  <section id="shell" class="shell" aria-label="游戏大厅">
    <div class="keyart" aria-hidden="true"></div>
    <header class="masthead">
      <div class="wordmark"><i aria-hidden="true"></i>FIREFIGHT</div>
      <button id="home-settings" class="quiet-button" type="button"><span class="settings-icon" aria-hidden="true"></span>设置</button>
    </header>
    <main id="home-panel" class="home-panel">
      <h1 class="title" aria-label="Firefight"><span>FIRE</span><span>FIGHT</span></h1>
      <p id="home-subtitle" class="subtitle">1V1</p>
      <div class="room-actions">
        <button id="create-room" class="primary-button" type="button">创建房间 <span aria-hidden="true">↗</span></button>
        <form id="join-room" class="join-form">
          <input id="invite-code" type="text" aria-label="邀请码" placeholder="输入邀请码" maxlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" required />
          <button id="join-button" type="submit">加入</button>
        </form>
        <button id="enter-practice" class="quiet-button practice-entry" type="button">单人靶场 <span aria-hidden="true">↗</span></button>
      </div>
    </main>
    <main id="waiting-panel" class="waiting-panel" hidden>
      <p class="map-name">旧铸造厂 <span>FOUNDRY</span></p>
      <h2 class="panel-title">对战房间</h2>
      <p id="room-note" class="room-note" aria-live="polite"></p>
      <div class="code-row">
        <div><span class="small-label">邀请码</span><strong id="room-code"></strong></div>
        <button id="copy-code" class="quiet-button" type="button">复制</button>
      </div>
      ${scoreSelector('room-score', '赛制')}
      <ul class="player-list">
        <li><div id="your-label"></div><span id="your-ready"></span></li>
        <li><div id="other-label"></div><span id="other-ready"></span></li>
      </ul>
      <div class="room-actions">
        <button id="ready-room" class="primary-button" type="button">准备</button>
        <button id="leave-room" class="quiet-button leave-button" type="button">离开房间</button>
      </div>
    </main>
    <footer class="shell-footer">
      <span class="map-name">旧铸造厂 <span>FOUNDRY</span></span>
      <span id="home-controls" hidden>触控操作</span>
    </footer>
  </section>
  <section id="hud" class="hud" aria-label="对战状态" hidden>
    <div id="match-scoreboard" class="scoreboard">
      <div class="score-left"><small>你</small><strong id="your-score">0</strong></div>
      <div class="round-clock"><small id="round-number"></small><strong id="round-time"></strong></div>
      <div class="score-right"><small>对手</small><strong id="opponent-score">0</strong></div>
    </div>
    <div id="practice-hud" class="practice-hud" hidden>
      <h2>单人靶场</h2>
      <div class="practice-stats"><span>开火 <b id="practice-shots">0</b></span><span>命中 <b id="practice-hits">0</b></span><span>命中率 <b id="practice-accuracy">0%</b></span></div>
      <div id="practice-last-hit" class="practice-last-hit" hidden></div>
    </div>
    <div class="hud-meta"><span id="hud-ping"></span><button type="button" id="practice-tuning" class="quiet-button hud-menu" hidden>枪械调校 <kbd id="practice-shortcut" aria-hidden="true">T</kbd></button><button type="button" id="game-settings" class="quiet-button hud-menu">菜单</button></div>
    <div id="crosshair" class="crosshair" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    <div id="hitmarker" class="hitmarker" aria-hidden="true">×</div>
    <div class="hud-bottom">
      <div id="health-readout" class="health-readout"><small>生命</small><strong id="hud-health">100</strong><div class="health-track"><span id="health-fill"></span></div></div>
      <div class="weapon-readout" role="group" aria-label="武器">
        <div id="weapon-ammo" class="weapon-ammo" role="group" aria-label="步枪弹药">
          <strong id="hud-ammo"></strong><span aria-hidden="true">/</span><span id="hud-reserve"></span>
        </div>
        <div class="weapon-slots">
          <button id="rifle-slot" class="weapon-slot" type="button" aria-keyshortcuts="1" aria-pressed="true">
            <kbd aria-hidden="true">1</kbd><span>步枪</span><i class="rifle-icon" aria-hidden="true"></i>
          </button>
          <button id="knife-slot" class="weapon-slot" type="button" aria-keyshortcuts="2" aria-pressed="false">
            <kbd aria-hidden="true">2</kbd><span>匕首</span><i class="knife-icon" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    </div>
  </section>
  <div id="signpost" class="signpost" hidden>
    <strong id="signpost-title"></strong>
    <p id="signpost-detail"></p>
  </div>
  <section id="result" class="modal result" aria-labelledby="result-title" hidden>
    <div class="modal-panel result-panel">
      <h2 id="result-title" class="panel-title"></h2>
      <div id="final-score" class="final-score"></div>
      <p id="result-status"></p>
      ${scoreSelector('rematch-score', '重赛赛制')}
      <button id="rematch" class="primary-button" type="button">重赛</button>
      <button id="leave-result" class="quiet-button leave-button" type="button">离开房间</button>
    </div>
  </section>
  <div id="touch-controls" class="touch-controls" aria-label="手机操作" hidden>
    <div id="touch-aim" class="touch-aim" aria-hidden="true"></div>
    <div id="touch-move" class="touch-move" data-touch-control="move" aria-hidden="true"><span class="stick-ring"><span id="touch-stick"></span></span></div>
    <button type="button" id="touch-fire" class="touch-fire" data-touch-control="fire">攻击</button>
    <button type="button" id="touch-crouch" class="touch-secondary" data-touch-control="crouch" aria-pressed="false">蹲下</button>
    <button type="button" id="touch-reload" class="touch-secondary" data-touch-control="reload">换弹</button>
    <button type="button" id="touch-weapon" class="touch-secondary" data-touch-control="weapon">切换</button>
  </div>
  <section id="settings" class="modal settings" aria-labelledby="settings-title" hidden>
    <div class="modal-panel settings-panel">
      <header class="settings-head"><h2 id="settings-title">游戏设置</h2><button id="close-settings" class="quiet-button" type="button">关闭</button></header>
      <form id="settings-form">
        <div class="settings-row"><label for="setting-mode">操作方式</label><select id="setting-mode" name="mode"><option value="auto">自动</option><option value="keyboard">键鼠</option><option value="touch">触控</option></select></div>
        <div id="settings-touch-layout-row" class="settings-row" hidden><span>触控键位</span><button id="settings-touch-layout" class="quiet-button" type="button">自定义布局</button></div>
        <div class="settings-row"><label for="setting-sensitivity">视角灵敏度</label><input id="setting-sensitivity" name="sensitivity" type="range" min="0.3" max="3" step="0.1" /></div>
        <div class="settings-row"><label for="setting-fps">帧率上限</label><select id="setting-fps" name="fps"><option>30</option><option>60</option><option>90</option><option>120</option><option>180</option></select></div>
        <div class="settings-row"><label for="setting-quality">画质</label><select id="setting-quality" name="quality"><option value="low">低</option><option value="high">高</option></select></div>
        <fieldset class="crosshair-settings">
          <legend>准星</legend>
          <div class="settings-row"><label for="setting-color">颜色</label><input id="setting-color" name="crosshairColor" type="color" /></div>
          <div class="settings-row"><label for="setting-size">线长</label><input id="setting-size" name="crosshairSize" type="range" min="2" max="18" /></div>
          <div class="settings-row"><label for="setting-thickness">线宽</label><input id="setting-thickness" name="crosshairThickness" type="range" min="1" max="5" /></div>
          <div class="settings-row"><label for="setting-gap">间距</label><input id="setting-gap" name="crosshairGap" type="range" min="1" max="14" /></div>
          <div class="settings-row"><label for="setting-opacity">不透明度</label><input id="setting-opacity" name="crosshairOpacity" type="range" min="0.2" max="1" step="0.05" /></div>
          <div class="settings-row"><label for="setting-outline">描边</label><input id="setting-outline" name="crosshairOutline" type="checkbox" /></div>
          <div class="crosshair-preview" aria-label="准星预览"><div class="crosshair" aria-hidden="true"><i></i><i></i><i></i><i></i></div></div>
        </fieldset>
      </form>
      <div class="settings-actions"><button id="reset-crosshair" class="quiet-button" type="button">恢复默认准星</button><button id="settings-practice-tuning" class="quiet-button" type="button" hidden>枪械调校</button><button id="settings-leave" class="quiet-button" type="button" hidden>离开房间</button></div>
    </div>
  </section>
  <section id="touch-layout-editor" class="modal touch-layout-modal" role="dialog" aria-modal="true" aria-labelledby="touch-layout-title" tabindex="-1" hidden>
    <div class="touch-layout-panel">
      <header class="touch-layout-head">
        <div><h2 id="touch-layout-title">触控键位</h2><p>拖动控件调整位置，选中后调整大小。</p></div>
        <span id="touch-layout-orientation" class="touch-layout-orientation"></span>
      </header>
      <div id="touch-layout-stage" class="touch-layout-stage">
        <div id="touch-layout-preview" class="touch-layout-preview" aria-label="触控布局预览">
          <span class="touch-layout-reticle" aria-hidden="true"></span>
          <button type="button" class="touch-move" data-touch-preview="move" aria-label="移动摇杆" aria-pressed="false"><span class="stick-ring"><span class="touch-layout-stick">摇杆</span></span></button>
          <button type="button" class="touch-fire" data-touch-preview="fire" aria-label="攻击" aria-pressed="false">攻击</button>
          <button type="button" class="touch-secondary" data-touch-preview="crouch" aria-pressed="false">蹲下</button>
          <button type="button" class="touch-secondary" data-touch-preview="reload" aria-label="换弹" aria-pressed="false">换弹</button>
          <button type="button" class="touch-secondary" data-touch-preview="weapon" aria-label="切换武器" aria-pressed="false">切换</button>
        </div>
      </div>
      <footer class="touch-layout-footer">
        <div class="touch-layout-sizing">
          <select id="touch-layout-selection" aria-label="选择键位"><option value="move">移动轮盘</option><option value="fire">攻击</option><option value="crouch">蹲下</option><option value="reload">换弹</option><option value="weapon">切换武器</option></select>
          <label for="touch-layout-size">大小</label>
          <input id="touch-layout-size" type="range" min="75" max="165" step="5" value="100" />
          <output id="touch-layout-size-value" for="touch-layout-size">100%</output>
        </div>
        <div class="touch-layout-actions">
          <button type="button" id="touch-layout-reset" class="quiet-button">重置当前布局</button>
          <button type="button" id="touch-layout-cancel" class="quiet-button">取消</button>
          <button type="button" id="touch-layout-save" class="primary-button">保存布局</button>
        </div>
      </footer>
    </div>
  </section>
  <section id="practice-panel" class="modal practice-modal" role="dialog" aria-modal="true" aria-labelledby="practice-panel-title" hidden>
    <div class="modal-panel settings-panel practice-panel">
      <header class="settings-head"><h2 id="practice-panel-title">枪械调校</h2><button id="practice-continue" class="quiet-button" type="button">关闭</button></header>
      <p class="practice-panel-note">参数即时应用于靶场，并保存在本机。</p>
      <form id="practice-form" class="practice-form">
        <fieldset><legend>射击与弹体</legend>${practiceFields('handling')}</fieldset>
        <fieldset><legend>命中伤害</legend>${practiceFields('damage')}</fieldset>
      </form>
      <div class="settings-actions practice-actions">
        <button id="practice-defaults" class="quiet-button" type="button">恢复默认参数</button>
        <button id="practice-reset" class="quiet-button" type="button">重置靶场</button>
        <button id="practice-leave" class="quiet-button" type="button">返回大厅</button>
      </div>
    </div>
  </section>
  <div id="toast" class="toast" role="status" hidden></div>
`;

function node<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing UI element ${id}`);
  return element as T;
}

function write(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.ceil(seconds));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

export class GameUI {
  readonly canvas: HTMLCanvasElement;
  readonly touchMove: HTMLElement;
  readonly touchStick: HTMLElement;
  readonly touchAim: HTMLElement;
  readonly touchFire: HTMLButtonElement;
  readonly touchCrouch: HTMLButtonElement;
  private readonly elements: Record<string, HTMLElement>;
  private readonly touchLayout: TouchLayoutEditor;
  private options = { ...defaultSettings };
  private practiceOptions = { ...defaultRangeTuning };
  private model: UIModel = { phase: 'home' };
  private roomCode = '';
  private noticeTimer = 0;
  private hitTimer = 0;

  constructor(private readonly actions: UIActions, practiceOnly = false) {
    const app = node('app');
    app.innerHTML = template;
    this.elements = Object.fromEntries(Array.from(app.querySelectorAll<HTMLElement>('[id]'), element => [element.id, element]));
    if (practiceOnly) {
      this.elements['home-subtitle'].textContent = '单人试玩';
      this.elements['create-room'].hidden = true;
      this.elements['join-room'].hidden = true;
    }
    this.canvas = node('game-canvas');
    this.touchMove = node('touch-move');
    this.touchStick = node('touch-stick');
    this.touchAim = node('touch-aim');
    this.touchFire = node('touch-fire');
    this.touchCrouch = node('touch-crouch');
    this.touchLayout = new TouchLayoutEditor(node('touch-layout-editor'), node('touch-controls'), app);

    const onClick = (id: string, callback: () => void) => this.elements[id].addEventListener('click', callback);
    const onTouchPress = (id: string, callback: () => void) => {
      this.elements[id].addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        callback();
      });
      this.elements[id].addEventListener('click', (event) => {
        // Keyboard and assistive activation use click with no pointer press.
        if (event.detail === 0) callback();
      });
    };
    const inviteInput = node<HTMLInputElement>('invite-code');
    inviteInput.addEventListener('input', () => {
      inviteInput.value = inviteInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    });
    this.elements['join-room'].addEventListener('submit', (event) => {
      event.preventDefault();
      const invite = inviteInput.value.trim();
      if (invite.length !== 6) this.setNotice('请输入 6 位邀请码');
      else actions.join(invite);
    });
    onClick('create-room', () => actions.create());
    onClick('enter-practice', () => actions.practice?.());
    for (const score of TARGET_SCORES) {
      onClick(`room-score-${score}`, () => actions.setTargetScore(score));
      onClick(`rematch-score-${score}`, () => actions.setTargetScore(score));
    }
    onClick('ready-room', () => actions.ready());
    onClick('rematch', () => actions.ready());
    for (const id of ['home-settings', 'game-settings']) onClick(id, () => this.toggleMenu(true));
    for (const id of ['leave-room', 'leave-result', 'settings-leave', 'practice-leave']) onClick(id, () => {
      this.setMenu(false);
      this.setPracticePanel(false);
      actions.leave();
    });
    onClick('close-settings', () => this.toggleMenu(false));
    onClick('settings-touch-layout', () => this.touchLayout.open());
    onClick('copy-code', () => void this.copyCode());
    onTouchPress('touch-crouch', () => actions.crouch());
    onTouchPress('touch-reload', () => actions.reload());
    onTouchPress('touch-weapon', () => actions.weapon());
    onClick('rifle-slot', () => actions.weapon('rifle'));
    onClick('knife-slot', () => actions.weapon('knife'));
    for (const id of ['practice-tuning', 'settings-practice-tuning']) onClick(id, () => actions.practicePanel?.(true));
    onClick('practice-continue', () => actions.practicePanel?.(false));
    onClick('practice-defaults', () => this.updatePracticeTuning({ ...defaultRangeTuning }));
    onClick('practice-reset', () => actions.resetPractice?.());
    onClick('reset-crosshair', () => {
      const next = { ...this.options };
      for (const name of Object.keys(defaultSettings) as Array<keyof UISettings>) {
        if (name.startsWith('crosshair')) Object.assign(next, { [name]: defaultSettings[name] });
      }
      this.updateSettings(next);
    });
    this.elements['settings-form'].addEventListener('input', (event) => this.readSetting(event.target));
    this.elements.settings.addEventListener('click', (event) => {
      if (event.target === this.elements.settings) this.toggleMenu(false);
    });
    this.elements['practice-form'].addEventListener('submit', (event) => event.preventDefault());
    this.elements['practice-form'].addEventListener('input', (event) => this.readPracticeTuning(event.target, false));
    this.elements['practice-form'].addEventListener('change', (event) => this.readPracticeTuning(event.target, true));
    this.elements['practice-panel'].addEventListener('click', (event) => {
      if (event.target === this.elements['practice-panel']) actions.practicePanel?.(false);
    });
    this.setSettings(this.options);
    this.setPracticeTuning(this.practiceOptions);
    this.render({ phase: 'home' });
  }

  render(model: UIModel) {
    this.model = model;
    const elements = this.elements;
    const home = model.phase === 'home';
    const waiting = model.phase === 'waiting';
    const inArena = !home && !waiting;
    const practice = model.phase === 'practice';
    elements.shell.hidden = inArena;
    elements['home-panel'].hidden = !home;
    elements['waiting-panel'].hidden = !waiting;
    elements.hud.hidden = !inArena;
    elements.result.hidden = model.phase !== 'result';
    elements['settings-leave'].hidden = home;
    elements['match-scoreboard'].hidden = practice;
    elements['practice-hud'].hidden = !practice;
    elements['health-readout'].hidden = practice;
    elements['practice-tuning'].hidden = !practice;
    elements['practice-shortcut'].hidden = Boolean(model.mobile);
    elements['settings-practice-tuning'].hidden = !practice;
    elements['settings-touch-layout-row'].hidden = !model.mobile;
    write(elements['settings-leave'], practice ? '返回大厅' : '离开房间');
    this.renderControls();
    elements['home-controls'].hidden = !model.mobile;
    document.documentElement.dataset.input = model.mobile ? 'touch' : 'keyboard';
    node<HTMLButtonElement>('create-room').disabled = Boolean(model.busy);
    node<HTMLButtonElement>('enter-practice').disabled = Boolean(model.busy);
    node<HTMLButtonElement>('join-button').disabled = Boolean(model.busy);
    this.roomCode = model.code ?? '';

    if (waiting || model.phase === 'result') {
      const id = waiting ? 'room-score' : 'rematch-score';
      const hasPreset = TARGET_SCORES.some(score => score === model.targetScore);
      elements[`${id}-options`].hidden = !model.isHost;
      elements[`${id}-value`].hidden = Boolean(model.isHost && hasPreset);
      write(elements[`${id}-value`], `${model.targetScore} 分制`);
      for (const score of TARGET_SCORES) {
        elements[`${id}-${score}`].setAttribute('aria-pressed', String(model.targetScore === score));
      }
    }
    if (waiting) {
      write(elements['room-note'], model.status ?? (model.players === 2 ? '双方准备后开始对战' : '把邀请码发给对手'));
      write(elements['room-code'], this.roomCode);
      write(elements['your-label'], model.isHost ? '你（房主）' : '你');
      write(elements['other-label'], model.isHost ? '对手' : '对手（房主）');
      write(elements['your-ready'], model.isReady ? '已准备' : '待准备');
      write(elements['other-ready'], model.players !== 2 ? '等待加入' : model.otherReady ? '已准备' : '待准备');
      write(elements['ready-room'], model.isReady ? '取消准备' : '准备');
      node<HTMLButtonElement>('ready-room').disabled = Boolean(model.busy);
    }
    if (inArena) this.renderHud(model);
    if (practice) this.renderPracticeHud(model.practiceStats);
    if (model.phase === 'result') {
      write(elements['result-title'], model.winner === true ? '对战胜利' : model.winner === false ? '对战失利' : '对战结束');
      write(elements['final-score'], `${model.score ?? 0}  —  ${model.opponentScore ?? 0}`);
      write(elements['result-status'], model.status ?? '双方准备后开始重赛');
      write(elements.rematch, model.isReady ? '取消重赛准备' : '重赛');
      node<HTMLButtonElement>('rematch').disabled = Boolean(model.busy);
    }
  }

  private renderControls() {
    const elements = this.elements;
    const model = this.model;
    const active = model.phase === 'playing' || model.phase === 'practice';
    const overlayOpen = !elements.settings.hidden || !elements['practice-panel'].hidden;
    const touchPlay = Boolean(model.mobile && active && !overlayOpen);
    elements['touch-controls'].hidden = !touchPlay;
    document.documentElement.toggleAttribute('data-touch-play', touchPlay);
    const canClickWeapon = active && !model.mobile && !overlayOpen;
    node<HTMLButtonElement>('rifle-slot').disabled = !canClickWeapon;
    node<HTMLButtonElement>('knife-slot').disabled = !canClickWeapon;
    elements.signpost.hidden = overlayOpen || !['countdown', 'roundEnd', 'paused'].includes(model.phase);
    if (!elements.signpost.hidden) {
      const titles: Partial<Record<UIModel['phase'], string>> = {
        countdown: String(Math.max(1, Math.ceil(model.countdown ?? 1))),
        roundEnd: '回合结束',
        paused: '等待重连',
      };
      write(elements['signpost-title'], titles[model.phase] ?? '');
      write(elements['signpost-detail'], model.status ?? (model.phase === 'countdown' ? '对战即将开始' : ''));
    }
  }

  setMenu(open: boolean) {
    this.elements.settings.hidden = !open;
    if (!open) this.touchLayout.close();
    this.renderControls();
  }

  setPracticePanel(open: boolean) {
    const panel = this.elements['practice-panel'];
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    if (open) {
      this.setPracticeTuning(this.practiceOptions);
      this.elements['practice-continue'].focus();
    }
    this.renderControls();
  }

  setPracticeTuning(tuning: RangeTuning) {
    this.practiceOptions = { ...tuning };
    for (const { key } of rangeTuningFields) {
      const control = node<HTMLInputElement>(`practice-${key}`);
      if (document.activeElement !== control) control.value = String(tuning[key]);
    }
  }

  setSettings(settings: UISettings) {
    this.options = { ...settings };
    const form = node<HTMLFormElement>('settings-form');
    for (const [name, value] of Object.entries(settings)) {
      const control = form.elements.namedItem(name);
      if (control instanceof HTMLInputElement && control.type === 'checkbox') control.checked = Boolean(value);
      else if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) control.value = String(value);
    }
    const style = this.elements.hud.parentElement?.style;
    if (!style) return;
    style.setProperty('--crosshair-color', settings.crosshairColor);
    style.setProperty('--crosshair-size', `${settings.crosshairSize}px`);
    style.setProperty('--crosshair-thickness', `${settings.crosshairThickness}px`);
    style.setProperty('--crosshair-gap', `${settings.crosshairGap}px`);
    style.setProperty('--crosshair-opacity', String(settings.crosshairOpacity));
    style.setProperty('--crosshair-outline', settings.crosshairOutline ? '0 0 0 1px #090b0c' : 'none');
  }

  setNotice(message: string) {
    window.clearTimeout(this.noticeTimer);
    const toast = this.elements.toast;
    write(toast, message);
    toast.hidden = !message;
    if (message) this.noticeTimer = window.setTimeout(() => { toast.hidden = true; }, 3200);
  }

  setHit() {
    window.clearTimeout(this.hitTimer);
    this.elements.hitmarker.classList.add('visible');
    this.hitTimer = window.setTimeout(() => this.elements.hitmarker.classList.remove('visible'), 150);
  }

  setCrosshair({ x, y, spread } = { x: 0, y: 0, spread: 0 }) {
    const { crosshair, hitmarker } = this.elements;
    const shift = x || y ? `${x.toFixed(2)}px ${y.toFixed(2)}px` : '';
    if (crosshair.style.translate !== shift) {
      crosshair.style.translate = shift;
      hitmarker.style.translate = shift;
    }
    const gap = spread ? `${spread.toFixed(2)}px` : '';
    if (crosshair.style.getPropertyValue('--crosshair-spread') !== gap) {
      crosshair.style.setProperty('--crosshair-spread', gap);
    }
  }

  private toggleMenu(open: boolean) {
    this.setMenu(open);
    this.actions.menu(open);
  }

  private renderHud(model: UIModel) {
    const elements = this.elements;
    write(elements['your-score'], String(model.score ?? 0));
    write(elements['opponent-score'], String(model.opponentScore ?? 0));
    const rule = model.targetScore ? ` · ${model.targetScore} 分制` : '';
    write(elements['round-number'], `第 ${model.round ?? 1} 回合${rule}`);
    write(elements['round-time'], formatTime(model.time ?? 0));
    const health = Math.max(0, Math.min(100, model.health ?? 100));
    write(elements['hud-health'], String(Math.ceil(health)));
    elements['health-fill'].style.width = `${health}%`;
    const knife = model.weapon === 'knife';
    elements['rifle-slot'].setAttribute('aria-pressed', String(!knife));
    elements['knife-slot'].setAttribute('aria-pressed', String(knife));
    elements['weapon-ammo'].hidden = knife;
    write(elements['touch-weapon'], knife ? '切枪' : '切刀');
    write(elements['hud-ammo'], String(model.ammo ?? 0));
    write(elements['hud-reserve'], model.phase === 'practice' ? '∞' : String(model.reserve ?? 0));
    write(elements['hud-ping'], model.ping === undefined ? '' : `${Math.round(model.ping)} ms`);
  }

  private renderPracticeHud(stats?: RangeStats) {
    const elements = this.elements;
    const shots = stats?.shots ?? 0;
    const hits = stats?.hits ?? 0;
    write(elements['practice-shots'], String(shots));
    write(elements['practice-hits'], String(hits));
    write(elements['practice-accuracy'], shots > 0 ? `${Math.round(hits / shots * 100)}%` : '—');
    const target = stats?.lastTarget;
    elements['practice-last-hit'].hidden = !target;
    if (target) {
      const details = [target];
      if (stats?.lastZone) details.push(zoneLabels[stats.lastZone]);
      if (stats?.lastDamage) details.push(`${stats.lastDamage} 点伤害`);
      write(elements['practice-last-hit'], details.join(' · '));
    }
  }

  private async copyCode() {
    if (!this.roomCode) return;
    if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(this.roomCode);
        this.setNotice('邀请码已复制');
        return;
      } catch {
        // The fallback also works on some local HTTP browsers.
      }
    }
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(this.elements['room-code']);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      if (document.execCommand('copy')) {
        selection.removeAllRanges();
        this.setNotice('邀请码已复制');
        return;
      }
    } catch {
      // Leave the code selected for manual copying.
    }
    this.setNotice('邀请码已选中，可手动复制');
  }

  private readSetting(target: EventTarget | null) {
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
    const key = target.name as keyof UISettings;
    if (!(key in this.options)) return;
    let value: string | number | boolean = target.value;
    if (target instanceof HTMLInputElement && target.type === 'checkbox') value = target.checked;
    else if (typeof this.options[key] === 'number') value = Number(target.value);
    this.updateSettings({ ...this.options, [key]: value });
  }

  private updateSettings(next: UISettings) {
    this.setSettings(next);
    this.actions.settings(next);
  }

  private readPracticeTuning(target: EventTarget | null, commit: boolean) {
    if (!(target instanceof HTMLInputElement) || !Object.hasOwn(this.practiceOptions, target.name)) return;
    const key = target.name as keyof RangeTuning;
    if (Number.isFinite(target.valueAsNumber)) {
      const next = sanitizeRangeTuning({ ...this.practiceOptions, [key]: target.valueAsNumber });
      if (next[key] !== this.practiceOptions[key]) this.updatePracticeTuning(next);
    }
    if (commit) target.value = String(this.practiceOptions[key]);
  }

  private updatePracticeTuning(tuning: RangeTuning) {
    this.setPracticeTuning(tuning);
    this.actions.practiceTuning?.(tuning);
  }
}
