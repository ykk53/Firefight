const controls = ['move', 'fire', 'crouch', 'reload', 'weapon'] as const;
type Control = (typeof controls)[number];
type Orientation = 'portrait' | 'landscape';
type Placement = { x: number; y: number; scale: number };
type Layout = Partial<Record<Control, Placement>>;
type Profiles = Record<Orientation, Layout>;
type Viewport = { width: number; height: number };

const storageKey = 'firefight-touch-layout-v1';
const minScale = 0.75;
const maxScale = 1.65;

const anchors: Record<Control, { side: 'left' | 'right'; sideGap: number; bottomGap: number }> = {
  move: { side: 'left', sideGap: 18, bottomGap: 18 },
  fire: { side: 'right', sideGap: 26, bottomGap: 63 },
  crouch: { side: 'right', sideGap: 118, bottomGap: 72 },
  reload: { side: 'right', sideGap: 18, bottomGap: 10 },
  weapon: { side: 'right', sideGap: 73, bottomGap: 10 },
};

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function initialSize(control: Control, viewport: Viewport) {
  const shortSide = Math.min(viewport.width, viewport.height);
  if (control === 'move') return clamp(shortSide * .24, 104, 150);
  if (control === 'fire') return clamp(shortSide * .16, 61, 84);
  return 47;
}

function placementFor(layout: Layout, control: Control, viewport: Viewport): Placement {
  const custom = layout[control];
  if (custom) return custom;
  const anchor = anchors[control];
  const offset = anchor.sideGap + initialSize(control, viewport) / 2;
  return {
    x: (anchor.side === 'left' ? offset : viewport.width - offset) / viewport.width,
    y: (viewport.height - anchor.bottomGap - initialSize(control, viewport) / 2) / viewport.height,
    scale: 1,
  };
}

function readProfiles(): Profiles {
  const profiles: Profiles = { portrait: {}, landscape: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<Profiles> | null;
    for (const orientation of ['portrait', 'landscape'] as const) {
      for (const control of controls) {
        const value = saved?.[orientation]?.[control];
        if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y) || !Number.isFinite(value.scale)) continue;
        profiles[orientation][control] = {
          x: clamp(value.x, 0, 1),
          y: clamp(value.y, 0, 1),
          scale: clamp(value.scale, minScale, maxScale),
        };
      }
    }
  } catch {
    // Defaults also work in browsers with storage disabled.
  }
  return profiles;
}

function element<T extends HTMLElement>(root: HTMLElement, selector: string): T {
  const item = root.querySelector<T>(selector);
  if (!item) throw new Error(`Missing touch layout element ${selector}`);
  return item;
}

function applyPosition(node: HTMLElement, control: Control, layout: Layout, viewport: Viewport, previewScale = 1) {
  const placement = placementFor(layout, control, viewport);
  const shortSide = Math.min(viewport.width, viewport.height);
  const size = Math.min(Math.max(38, initialSize(control, viewport) * placement.scale), shortSide * .7);
  const inset = size / 2 + Math.min(4, shortSide * .15);
  const x = clamp(placement.x * viewport.width, inset, viewport.width - inset);
  const y = clamp(placement.y * viewport.height, inset, viewport.height - inset);
  node.style.setProperty('--control-x', `${x * previewScale}px`);
  node.style.setProperty('--control-y', `${y * previewScale}px`);
  node.style.setProperty('--control-size', `${size * previewScale}px`);
  node.setAttribute('data-positioned', '');
}

export class TouchLayoutEditor {
  private saved = readProfiles();
  private draft: Profiles | null = null;
  private selected: Control = 'fire';
  private orientation: Orientation = 'portrait';
  private viewport: Viewport = { width: 1, height: 1 };
  private drag: { id: number; control: Control; offsetX: number; offsetY: number } | null = null;
  private returnFocus: HTMLElement | null = null;
  private readonly liveButtons: Record<Control, HTMLElement>;
  private readonly previewButtons: Record<Control, HTMLElement>;
  private readonly stage: HTMLElement;
  private readonly preview: HTMLElement;
  private readonly slider: HTMLInputElement;
  private readonly sliderValue: HTMLElement;
  private readonly selection: HTMLSelectElement;
  private readonly orientationLabel: HTMLElement;
  private readonly cancelButton: HTMLButtonElement;

  constructor(private readonly panel: HTMLElement, private readonly live: HTMLElement, private readonly app: HTMLElement) {
    this.stage = element(panel, '#touch-layout-stage');
    this.preview = element(panel, '#touch-layout-preview');
    this.slider = element(panel, '#touch-layout-size');
    this.sliderValue = element(panel, '#touch-layout-size-value');
    this.selection = element(panel, '#touch-layout-selection');
    this.orientationLabel = element(panel, '#touch-layout-orientation');
    this.cancelButton = element(panel, '#touch-layout-cancel');
    this.liveButtons = this.findControls(live, 'data-touch-control');
    this.previewButtons = this.findControls(this.preview, 'data-touch-preview');

    for (const control of controls) {
      const button = this.previewButtons[control];
      button.addEventListener('click', () => this.select(control));
      button.addEventListener('pointerdown', (event) => this.startDrag(event, control, button));
      button.addEventListener('pointermove', (event) => this.moveDrag(event));
      for (const kind of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        button.addEventListener(kind, (event) => {
          if ((event as PointerEvent).pointerId === this.drag?.id) this.drag = null;
        });
      }
    }

    this.selection.addEventListener('change', () => {
      const control = controls.find((key) => key === this.selection.value);
      if (control) this.select(control);
    });
    this.slider.addEventListener('input', () => {
      if (!this.draft) return;
      const layout = this.draft[this.orientation];
      const placement = placementFor(layout, this.selected, this.viewport);
      layout[this.selected] = { ...placement, scale: clamp(this.slider.valueAsNumber / 100, minScale, maxScale) };
      this.drawPreview();
    });
    this.cancelButton.addEventListener('click', () => this.close());
    element(panel, '#touch-layout-reset').addEventListener('click', () => {
      if (this.draft) this.draft[this.orientation] = {};
      this.drawPreview();
    });
    element(panel, '#touch-layout-save').addEventListener('click', () => this.save());
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    });

    const observer = new ResizeObserver(this.resize);
    observer.observe(app);
    observer.observe(this.stage);
    window.addEventListener('resize', this.resize);
    this.resize();
  }

  open() {
    if (this.draft) return;
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.draft = { portrait: { ...this.saved.portrait }, landscape: { ...this.saved.landscape } };
    this.panel.hidden = false;
    this.resize();
    this.cancelButton.focus({ preventScroll: true });
  }

  close() {
    if (!this.draft) return;
    this.draft = null;
    this.drag = null;
    this.panel.hidden = true;
    if (this.returnFocus?.isConnected && !this.returnFocus.closest('[hidden]')) {
      this.returnFocus.focus({ preventScroll: true });
    }
    this.returnFocus = null;
  }

  private save() {
    if (!this.draft) return;
    this.saved = this.draft;
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.saved));
    } catch {
      // Keep the edited layout available for the current page.
    }
    this.close();
    this.resize();
  }

  private findControls(root: HTMLElement, attribute: string) {
    return Object.fromEntries(controls.map((control) => [control, element(root, `[${attribute}="${control}"]`)])) as Record<Control, HTMLElement>;
  }

  private resize = () => {
    const width = this.app.clientWidth;
    const height = this.app.clientHeight;
    const style = getComputedStyle(this.live);
    const inset = (side: 'left' | 'right' | 'top' | 'bottom') => Number.parseFloat(style[side]) || 0;
    const orientation = width > height ? 'landscape' : 'portrait';
    if (orientation !== this.orientation) this.drag = null;
    this.orientation = orientation;
    this.viewport = {
      width: Math.max(1, width - inset('left') - inset('right')),
      height: Math.max(1, height - inset('top') - inset('bottom')),
    };
    for (const control of controls) applyPosition(this.liveButtons[control], control, this.saved[orientation], this.viewport);
    this.drawPreview();
  };

  private select(control: Control) {
    this.selected = control;
    this.drawPreview();
  }

  private drawPreview() {
    if (!this.draft) return;
    const { width, height } = this.viewport;
    const scale = Math.min(this.stage.clientWidth / width, this.stage.clientHeight / height);
    if (scale <= 0) return;
    this.preview.style.width = `${width * scale}px`;
    this.preview.style.height = `${height * scale}px`;
    this.orientationLabel.textContent = this.orientation === 'landscape' ? '横屏布局' : '竖屏布局';
    const layout = this.draft[this.orientation];
    for (const control of controls) {
      const node = this.previewButtons[control];
      applyPosition(node, control, layout, this.viewport, scale);
      node.setAttribute('aria-pressed', String(control === this.selected));
    }
    const size = Math.round(placementFor(layout, this.selected, this.viewport).scale * 100);
    this.selection.value = this.selected;
    this.slider.value = String(size);
    this.sliderValue.textContent = `${size}%`;
  }

  private startDrag(event: PointerEvent, control: Control, button: HTMLElement) {
    if (!this.draft || this.drag || event.button !== 0) return;
    const bounds = button.getBoundingClientRect();
    this.select(control);
    this.drag = {
      id: event.pointerId,
      control,
      offsetX: event.clientX - (bounds.left + bounds.width / 2),
      offsetY: event.clientY - (bounds.top + bounds.height / 2),
    };
    button.setPointerCapture(event.pointerId);
  }

  private moveDrag(event: PointerEvent) {
    const drag = this.drag;
    if (!this.draft || drag?.id !== event.pointerId) return;
    const bounds = this.preview.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return;
    const layout = this.draft[this.orientation];
    const previous = placementFor(layout, drag.control, this.viewport);
    layout[drag.control] = {
      ...previous,
      x: clamp((event.clientX - bounds.left - drag.offsetX) / bounds.width, 0, 1),
      y: clamp((event.clientY - bounds.top - drag.offsetY) / bounds.height, 0, 1),
    };
    this.drawPreview();
  }
}
