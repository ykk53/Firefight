import type { PlayerInput, Weapon } from '../shared/protocol';

type InputElements = {
  canvas: HTMLCanvasElement;
  touchMove: HTMLElement;
  touchStick: HTMLElement;
  touchAim: HTMLElement;
  touchFire: HTMLElement;
};

const movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export class GameInput {
  yaw = 0;
  pitch = 0;
  weapon: Weapon = 'rifle';
  sensitivity = 1;
  enabled = false;
  touch = false;
  private keys = new Set<string>();
  private move: { id: number; x: number; y: number } | null = null;
  private aim: { id: number; x: number; y: number } | null = null;
  private firePointer: number | null = null;
  private joystickX = 0;
  private joystickZ = 0;
  private mouseFire = false;
  private pressed = false;
  private reloadPressed = false;

  constructor(private readonly elements: InputElements, private readonly menu: () => void) {
    const { canvas, touchMove, touchAim, touchFire } = elements;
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
    canvas.addEventListener('mousedown', (event) => {
      if (!this.enabled || this.touch) return;
      if (event.button === 0) {
        this.mouseFire = true;
        this.pressed = true;
        this.lockPointer();
      }
    });
    window.addEventListener('mouseup', (event) => {
      if (event.button === 0) this.mouseFire = false;
    });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());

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
    if (movementKeys.has(event.code)) {
      event.preventDefault();
      this.keys.add(event.code);
      if (!event.repeat) this.lockPointer();
    }
    if (event.repeat) return;
    if (event.code === 'KeyR') this.reload();
    if (event.code === 'Digit1') this.weapon = 'rifle';
    if (event.code === 'Digit2') this.weapon = 'knife';
  };

  private look(x: number, y: number, touch: boolean) {
    const speed = (touch ? 0.0038 : 0.0021) * this.sensitivity;
    this.yaw = (this.yaw - x * speed) % (Math.PI * 2);
    this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch - y * speed));
  }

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
    this.keys.clear();
    this.mouseFire = false;
    this.pressed = false;
    this.reloadPressed = false;
    this.stopMove();
    this.aim = null;
    this.firePointer = null;
    this.elements.touchFire.classList.remove('is-held');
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

  switchWeapon() {
    if (this.enabled) this.weapon = this.weapon === 'rifle' ? 'knife' : 'rifle';
  }

  sample(seq: number, roundId: number): PlayerInput {
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    const back = this.keys.has('KeyS') || this.keys.has('ArrowDown');
    const forward = this.keys.has('KeyW') || this.keys.has('ArrowUp');
    const enabled = this.enabled;
    const moveX = enabled ? (this.touch ? this.joystickX : Number(right) - Number(left)) : 0;
    const moveZ = enabled ? (this.touch ? this.joystickZ : Number(forward) - Number(back)) : 0;
    const command = {
      seq, roundId, moveX, moveZ, yaw: this.yaw, pitch: this.pitch, weapon: this.weapon,
      fire: enabled && (this.mouseFire || this.firePointer !== null || this.pressed),
      reload: enabled && this.reloadPressed,
    };
    this.pressed = false;
    this.reloadPressed = false;
    return command;
  }
}
