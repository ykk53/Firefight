import type { PlayerInput, Weapon } from '../shared/protocol';

type InputElements = {
  canvas: HTMLCanvasElement;
  touchMove: HTMLElement;
  touchStick: HTMLElement;
  touchAim: HTMLElement;
  touchFire: HTMLElement;
  touchCrouch: HTMLButtonElement;
};

const movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const edgeSwipeZone = 20;
const weaponWheelGapMs = 100;

export class GameInput {
  yaw = 0;
  pitch = 0;
  weapon: Weapon = 'rifle';
  sensitivity = 1;
  enabled = false;
  touch = false;
  private keys = new Set<string>();
  private movementPresses = new Set<string>();
  private move: { id: number; x: number; y: number } | null = null;
  private aim: { id: number; x: number; y: number } | null = null;
  private firePointer: number | null = null;
  private joystickX = 0;
  private joystickZ = 0;
  private mouseFire = false;
  private touchCrouching = false;
  private pressed = false;
  private reloadPressed = false;
  private lastWeaponWheel: { time: number; direction: number } | null = null;

  constructor(
    private readonly elements: InputElements,
    private readonly menu: () => void,
    private readonly fireChanged: () => void,
  ) {
    const { canvas, touchMove, touchAim, touchFire, touchCrouch } = elements;
    window.addEventListener('keydown', this.keyDown);
    window.addEventListener('keyup', (event) => this.keys.delete(event.code));
    window.addEventListener('blur', () => this.clear());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clear();
    });
    document.addEventListener('pointerlockchange', () => {
      if (document.pointerLockElement !== canvas) this.clear();
    });

    document.addEventListener('mousemove', (event) => {
      if (this.enabled && !this.touch && (document.pointerLockElement === canvas || event.target === canvas)) {
        this.look(event.movementX, event.movementY, false);
      }
    });
    document.addEventListener('wheel', (event) => {
      if (!this.enabled || this.touch || event.ctrlKey || !event.deltaY) return;
      if (document.pointerLockElement !== canvas && event.target !== canvas) return;

      event.preventDefault();
      const direction = Math.sign(event.deltaY);
      const previous = this.lastWeaponWheel;
      this.lastWeaponWheel = { time: event.timeStamp, direction };
      if (!previous || direction !== previous.direction || event.timeStamp - previous.time >= weaponWheelGapMs) {
        this.switchWeapon();
      }
    }, { passive: false });
    canvas.addEventListener('mousedown', (event) => {
      if (!this.enabled || this.touch) return;
      if (event.button === 0 && !this.mouseFire) {
        this.mouseFire = true;
        this.pressed = true;
        this.fireChanged();
        this.lockPointer();
      }
    });
    window.addEventListener('mouseup', (event) => {
      if (event.button !== 0 || !this.mouseFire) return;
      this.mouseFire = false;
      this.fireChanged();
    });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    for (const surface of [canvas, touchMove, touchAim, touchFire, touchCrouch]) {
      surface.addEventListener('touchstart', this.guardEdgeSwipe, { passive: false });
    }

    touchMove.addEventListener('pointerdown', (event) => this.startMove(event));
    touchMove.addEventListener('pointermove', (event) => this.updateMove(event));
    touchAim.addEventListener('pointerdown', (event) => this.startAim(event));
    touchAim.addEventListener('pointermove', (event) => this.updateAim(event));
    touchFire.addEventListener('pointerdown', (event) => {
      if (!this.enabled || !this.touch || this.firePointer !== null) return;
      event.preventDefault();
      touchFire.setPointerCapture(event.pointerId);
      this.firePointer = event.pointerId;
      this.pressed = true;
      this.fireChanged();
      if (!this.aim) this.aim = { id: event.pointerId, x: event.clientX, y: event.clientY };
      touchFire.classList.add('is-held');
    });
    touchFire.addEventListener('pointermove', (event) => this.updateAim(event));

    for (const element of [touchMove, touchAim, touchFire]) {
      for (const kind of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        element.addEventListener(kind, (event) => this.endTouch(event as PointerEvent));
      }
    }
  }

  private keyDown = (event: KeyboardEvent) => {
    if (event.code === 'Escape') {
      if (this.enabled) this.menu();
      return;
    }
    if (!this.enabled || this.touch || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.code === 'ControlLeft' || event.code === 'ControlRight') {
      event.preventDefault();
      this.keys.add(event.code);
      return;
    }
    if (movementKeys.has(event.code)) {
      event.preventDefault();
      this.keys.add(event.code);
      if (!event.repeat) {
        this.movementPresses.add(event.code);
        this.lockPointer();
      }
    }
    if (event.ctrlKey && ['KeyR', 'Digit1', 'Digit2', 'Numpad1', 'Numpad2'].includes(event.code)) event.preventDefault();
    if (event.repeat) return;
    if (event.code === 'KeyR') this.reload();
    if (event.code === 'Digit1' || event.code === 'Numpad1') this.weapon = 'rifle';
    if (event.code === 'Digit2' || event.code === 'Numpad2') this.weapon = 'knife';
  };

  private look(x: number, y: number, touch: boolean) {
    const speed = (touch ? 0.0038 : 0.0021) * this.sensitivity;
    this.yaw = (this.yaw - x * speed) % (Math.PI * 2);
    this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch - y * speed));
  }

  private guardEdgeSwipe = (event: TouchEvent) => {
    if (!this.enabled || !this.touch || !event.cancelable) return;
    const width = window.innerWidth;
    // Safari can commit to browser navigation on the initial touch.
    for (const { clientX } of event.changedTouches) {
      if (clientX <= edgeSwipeZone || clientX >= width - edgeSwipeZone) {
        event.preventDefault();
        return;
      }
    }
  };

  lockPointer() {
    const { canvas } = this.elements;
    if (!this.enabled || this.touch || document.pointerLockElement || !canvas.requestPointerLock) return;
    try {
      void canvas.requestPointerLock()?.catch(() => {});
    } catch {
      // Desktop input works over the canvas when pointer lock is unavailable.
    }
  }

  private startMove(event: PointerEvent) {
    if (!this.enabled || !this.touch || this.move) return;
    event.preventDefault();
    const rect = this.elements.touchMove.getBoundingClientRect();
    this.elements.touchMove.setPointerCapture(event.pointerId);
    this.move = { id: event.pointerId, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    this.updateMove(event);
  }

  private updateMove(event: PointerEvent) {
    if (this.move?.id !== event.pointerId) return;
    const dx = event.clientX - this.move.x;
    const dy = event.clientY - this.move.y;
    const distance = Math.hypot(dx, dy);
    const radius = Math.max(24, this.elements.touchMove.clientWidth * 0.32);
    const visualScale = Math.min(1, radius / (distance || 1));
    const strength = Math.max(0, Math.min(1, (distance / radius - 0.1) / 0.9));
    this.joystickX = dx / (distance || 1) * strength;
    this.joystickZ = -dy / (distance || 1) * strength;
    const style = this.elements.touchStick.style;
    style.setProperty('--stick-x', `${dx * visualScale}px`);
    style.setProperty('--stick-y', `${dy * visualScale}px`);
    style.translate = `${dx * visualScale}px ${dy * visualScale}px`;
  }

  private startAim(event: PointerEvent) {
    if (!this.enabled || !this.touch || this.aim) return;
    event.preventDefault();
    this.elements.touchAim.setPointerCapture(event.pointerId);
    this.aim = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  private updateAim(event: PointerEvent) {
    if (this.aim?.id !== event.pointerId) return;
    this.look(event.clientX - this.aim.x, event.clientY - this.aim.y, true);
    this.aim.x = event.clientX;
    this.aim.y = event.clientY;
  }

  private endTouch(event: PointerEvent) {
    if (this.move?.id === event.pointerId) this.stopMove();
    if (this.aim?.id === event.pointerId) this.aim = null;
    if (this.firePointer === event.pointerId) {
      this.firePointer = null;
      this.elements.touchFire.classList.remove('is-held');
      if (event.type === 'pointercancel') this.pressed = false;
      this.fireChanged();
    }
  }

  private stopMove() {
    this.move = null;
    this.joystickX = 0;
    this.joystickZ = 0;
    const style = this.elements.touchStick.style;
    style.removeProperty('--stick-x');
    style.removeProperty('--stick-y');
    style.removeProperty('translate');
  }

  clear() {
    const firing = this.mouseFire || this.firePointer !== null;
    this.keys.clear();
    this.movementPresses.clear();
    this.mouseFire = false;
    this.touchCrouching = false;
    this.elements.touchCrouch.setAttribute('aria-pressed', 'false');
    this.pressed = false;
    this.reloadPressed = false;
    this.lastWeaponWheel = null;
    this.stopMove();
    this.aim = null;
    this.firePointer = null;
    this.elements.touchFire.classList.remove('is-held');
    if (firing) this.fireChanged();
  }

  reset(yaw: number, pitch: number, weapon: Weapon) {
    this.clear();
    this.yaw = yaw;
    this.pitch = pitch;
    this.weapon = weapon;
  }

  reload() {
    if (this.enabled) this.reloadPressed = true;
  }

  toggleCrouch() {
    if (!this.enabled || !this.touch) return;
    this.touchCrouching = !this.touchCrouching;
    this.elements.touchCrouch.setAttribute('aria-pressed', String(this.touchCrouching));
  }

  switchWeapon(weapon: Weapon = this.weapon === 'rifle' ? 'knife' : 'rifle') {
    if (this.enabled) this.weapon = weapon;
  }

  private movementAxis(negative: string, negativeArrow: string, positive: string, positiveArrow: string) {
    const minus = this.keys.has(negative) || this.keys.has(negativeArrow);
    const plus = this.keys.has(positive) || this.keys.has(positiveArrow);
    if (minus || plus) return Number(plus) - Number(minus);

    // Keep a tap that started and ended between two simulation ticks for one sample.
    const tappedMinus = this.movementPresses.has(negative) || this.movementPresses.has(negativeArrow);
    const tappedPlus = this.movementPresses.has(positive) || this.movementPresses.has(positiveArrow);
    return Number(tappedPlus) - Number(tappedMinus);
  }

  sample(seq: number, roundId: number, source: 'tick' | 'trigger' = 'tick'): PlayerInput {
    const enabled = this.enabled;
    const moveX = enabled ? (this.touch ? this.joystickX : this.movementAxis('KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight')) : 0;
    const moveZ = enabled ? (this.touch ? this.joystickZ : this.movementAxis('KeyS', 'ArrowDown', 'KeyW', 'ArrowUp')) : 0;
    // A trigger packet must not consume a brief movement tap before local prediction.
    if (source === 'tick') this.movementPresses.clear();
    const command = {
      seq, roundId, moveX, moveZ, yaw: this.yaw, pitch: this.pitch, weapon: this.weapon,
      crouching: enabled && (this.touch ? this.touchCrouching : this.keys.has('ControlLeft') || this.keys.has('ControlRight')),
      fire: enabled && (this.mouseFire || this.firePointer !== null || this.pressed),
      reload: enabled && this.reloadPressed,
    };
    this.pressed = false;
    this.reloadPressed = false;
    return command;
  }
}
