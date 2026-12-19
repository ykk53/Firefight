import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { obstacles, type ArenaObstacle } from '../shared/arena';
import { eyePosition, recoverRecoil, rifleSpread } from '../shared/combat';
import { CROUCH_DROP, type AimOffset, type ImpactEvent, type PlayerView, type ProjectileProgress, type ShotEvent, type Weapon } from '../shared/protocol';
import { rangeBoards, rangeDummies, rangeWalls } from '../shared/range';
import { crouchAmount } from '../shared/simulation';

type Material = THREE.MeshStandardMaterial;
type Parent = THREE.Group | THREE.Scene;
type Tracer = {
  trail: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  head: THREE.Sprite;
  origin: THREE.Vector3;
  direction: THREE.Vector3;
  muzzleOffset: THREE.Vector3 | null;
  start: number;
  speed: number;
  range: number;
  length: number;
  distance: number;
  confirmedDistance: number | null;
  fade: number | null;
  updatedAt: number;
};
type Spark = { sprite: THREE.Sprite; life: number; size: number };
type RangeSignal = { material: THREE.MeshBasicMaterial; flash: number };
type RangeDummy = RangeSignal & { group: THREE.Group; model: THREE.Group; health: THREE.Group; healthFill: THREE.Mesh };

const up = new THREE.Vector3(0, 1, 0);
const tracerFadeSeconds = .10;

function textureCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  return [canvas, canvas.getContext('2d')!];
}

function surface(kind: 'ground' | 'cement' | 'metal'): THREE.CanvasTexture {
  const [canvas, ctx] = textureCanvas(256);
  let seed = 32719;
  const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  ctx.fillStyle = kind === 'metal' ? '#c5c4be' : '#acada8';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 5700; i += 1) {
    const light = random() > 0.48;
    ctx.fillStyle = light ? 'rgba(242,238,224,0.13)' : kind === 'metal' ? 'rgba(39,42,41,0.07)' : 'rgba(39,42,41,0.15)';
    const width = kind === 'metal' ? 1 + random() * 14 : 1 + random() * 3;
    ctx.fillRect(random() * 256, random() * 256, width, 1 + random() * 2);
  }
  if (kind !== 'metal') {
    for (let i = 0; i < 48; i += 1) {
      const x = random() * 256;
      const y = random() * 256;
      const radius = 8 + random() * 28;
      const stain = ctx.createRadialGradient(x, y, 0, x, y, radius);
      stain.addColorStop(0, 'rgba(44,48,43,0.16)');
      stain.addColorStop(1, 'rgba(44,48,43,0)');
      ctx.fillStyle = stain;
      ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
  }
  if (kind === 'ground') {
    ctx.fillStyle = '#4d504d';
    ctx.fillRect(0, 0, 1.4, 256);
    ctx.fillRect(0, 0, 256, 1.4);
    ctx.fillStyle = 'rgba(235,227,205,0.14)';
    ctx.fillRect(2, 2, 254, 1);
    ctx.fillRect(2, 2, 1, 254);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  return texture;
}

function softTexture(shadow: boolean): THREE.CanvasTexture {
  const [canvas, ctx] = textureCanvas(64);
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  const rgb = shadow ? '14,18,22' : '255,236,190';
  gradient.addColorStop(0, `rgba(${rgb},1)`);
  gradient.addColorStop(shadow ? 0.53 : 0.24, `rgba(${rgb},0.46)`);
  gradient.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

function tracerTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = textureCanvas(64);
  const glow = ctx.createLinearGradient(0, 0, 64, 0);
  glow.addColorStop(0, 'rgba(255,87,16,0)');
  glow.addColorStop(.30, 'rgba(255,107,26,.26)');
  glow.addColorStop(.44, 'rgba(255,169,60,.85)');
  glow.addColorStop(.50, '#fff2b6');
  glow.addColorStop(.56, 'rgba(255,169,60,.85)');
  glow.addColorStop(.70, 'rgba(255,107,26,.26)');
  glow.addColorStop(1, 'rgba(255,87,16,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 64, 64);

  const fade = ctx.createLinearGradient(0, 0, 0, 64);
  fade.addColorStop(0, '#fff');
  fade.addColorStop(.30, 'rgba(255,255,255,.77)');
  fade.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 64, 64);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function mat(color: number, map?: THREE.Texture, metalness = 0.05): Material {
  return new THREE.MeshStandardMaterial({ color, map: map ?? null, metalness: metalness * .65, roughness: 0.84 });
}

function box(parent: Parent, material: THREE.Material, w: number, h: number, d: number, x: number, y: number, z: number): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

function tube(parent: THREE.Object3D, material: THREE.Material, top: number, bottom: number, h: number, x: number, y: number, z: number): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(top, bottom, h, 10), material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

function floorMark(parent: Parent, material: THREE.Material, w: number, d: number, x: number, z: number, y = 0.01): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, d), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

function sign(label: string): THREE.MeshBasicMaterial {
  const [canvas, ctx] = textureCanvas(256);
  ctx.fillStyle = '#26343a';
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = '#d5a75f';
  ctx.fillRect(15, 15, 226, 226);
  ctx.fillStyle = '#333638';
  ctx.fillRect(20, 20, 216, 216);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#e9bd76';
  ctx.font = 'bold 114px monospace';
  ctx.fillText(label, 128, 139);
  ctx.fillStyle = '#e5d5b5';
  ctx.font = 'bold 22px monospace';
  ctx.fillText('FOUNDRY', 128, 190);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshBasicMaterial({ map });
}

function batch(parent: THREE.Group): THREE.Group {
  const buckets = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const shadowReceivers = new Set<THREE.Material>();
  parent.updateMatrixWorld(true);
  parent.traverse((object) => {
    if (!(object instanceof THREE.Mesh) || Array.isArray(object.material)) return;
    const source = object.geometry as THREE.BufferGeometry;
    const geometry = source.index ? source.toNonIndexed() : source.clone();
    geometry.applyMatrix4(object.matrixWorld);
    const existing = buckets.get(object.material);
    if (existing) existing.push(geometry);
    else buckets.set(object.material, [geometry]);
    if (object.receiveShadow) shadowReceivers.add(object.material);
    source.dispose();
  });
  const result = new THREE.Group();
  for (const [material, geometries] of buckets) {
    const geometry = mergeGeometries(geometries);
    geometries.forEach((item) => item.dispose());
    if (!geometry) continue;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = shadowReceivers.has(material);
    result.add(mesh);
  }
  return result;
}

function sky(): THREE.Mesh {
  const material = new THREE.ShaderMaterial({
    depthWrite: false,
    side: THREE.BackSide,
    uniforms: { sunDirection: { value: new THREE.Vector3(-0.43, 0.24, -0.93).normalize() } },
    vertexShader: `varying vec3 vWorld; void main() { vWorld = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      varying vec3 vWorld;
      uniform vec3 sunDirection;
      void main() {
        vec3 direction = normalize(vWorld);
        float height = clamp(direction.y * 1.7 + .15, 0., 1.);
        float toward = max(0., dot(sunDirection, direction));
        vec3 color = mix(vec3(.58,.40,.30), vec3(.11,.22,.35), pow(height,.47));
        color += vec3(.39,.19,.075) * pow(toward,8.0);
        color += vec3(1.3,.77,.36) * smoothstep(.9986,.9995,toward);
        float wisps = sin(direction.y * 155. + direction.x * 5. + sin(direction.z * 11.) * 2.) * sin(direction.y * 57. + direction.z * 4.);
        color += vec3(.09,.065,.046) * max(wisps,0.) * (1. - height);
        gl_FragColor = vec4(color,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(118, 24, 12), material);
  mesh.renderOrder = -5;
  return mesh;
}

function buildYard(soft: THREE.Texture, lightTexture: THREE.Texture): THREE.Group {
  const yard = new THREE.Group();
  const cement = surface('cement');
  const sheets = surface('metal');
  const asphalt = surface('ground');
  asphalt.repeat.set(10, 14);
  const stone = mat(0x797e7e, cement);
  const wall = mat(0x767d7c, cement);
  const dirtyBase = mat(0x555e60, cement);
  const roofing = mat(0x35474c, sheets, 0.4);
  const framing = mat(0x495457, sheets, 0.2);
  const rib = mat(0x28383d, sheets, 0.35);
  const amber = mat(0xc3914d, sheets, 0.18);
  const paint = mat(0xc0a872);
  const hot = new THREE.MeshBasicMaterial({ color: 0xffce80 });
  const glass = mat(0x526b70, undefined, 0.33);
  const shadow = new THREE.MeshBasicMaterial({ map: soft, transparent: true, opacity: 0.72, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
  const glow = new THREE.MeshBasicMaterial({ color: 0xe2a050, map: lightTexture, transparent: true, opacity: 0.31, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, blending: THREE.AdditiveBlending });
  const cargo = new Map<number, Material>();
  const yardFloor = floorMark(yard, mat(0x727778, asphalt), 49, 64, 0, 0, 0);
  yardFloor.receiveShadow = true;
  for (const x of [-16.5, 16.5]) {
    for (let z = -23; z < 25; z += 5) floorMark(yard, paint, 0.095, 2.8, x, z, 0.013);
  }
  for (const z of [-20.2, 20.2]) {
    floorMark(yard, paint, 7.4, 0.085, 0, z, 0.013);
    for (const x of [-3.7, 3.7]) floorMark(yard, paint, 0.085, 3.1, x, z + Math.sign(z) * 1.55, 0.013);
  }
  for (const prop of obstacles) {
    const { x, y, z, width: w, height: h, depth: d, style } = prop;
    if (style !== 'boundary') floorMark(yard, shadow, w + 4.6, d + 4.6, x + 0.24, z + 0.38, 0.008);
    if (style === 'boundary') {
      box(yard, wall, w, h, d, x, y, z);
      box(yard, roofing, w + 0.05, 0.15, d + 0.05, x, h, z);
      box(yard, dirtyBase, w + 0.035, 0.66, d + 0.035, x, 0.33, z);
      const side = d > w;
      const count = Math.floor((side ? d : w) / 4.5);
      for (let i = 0; i <= count; i += 1) {
        const distance = (i - count / 2) * 4.45;
        box(yard, framing, side ? w + 0.075 : 0.18, h, side ? 0.18 : d + 0.075, x + (side ? 0 : distance), y, z + (side ? distance : 0));
      }
    } else if (style === 'cargo') {
      const color = prop.color ?? 0x69514e;
      let material = cargo.get(color);
      if (!material) {
        material = mat(color, sheets, 0.25);
        cargo.set(color, material);
      }
      buildCargo(yard, prop, material, rib, framing, amber);
    } else if (style === 'workshop') {
      box(yard, stone, w, h, d, x, y, z);
      box(yard, roofing, w + .10, .22, d + .1, x, h, z);
      for (const s of [-1, 1]) {
        const face = z + s * (d / 2 + .018);
        box(yard, framing, 3.45, 2.73, .06, x, 1.48, face);
        box(yard, roofing, 3.04, 2.43, .075, x, 1.39, face + s * .017);
        for (let j = 0; j < 11; j += 1) box(yard, rib, 3.01, .035, .055, x, .29 + j * .213, face + s * .057);
        const panel = new THREE.Mesh(new THREE.PlaneGeometry(.87, .87), sign(s === -1 ? '04' : '05'));
        panel.position.set(x + s * 2.62, 2.75, face + s * .055);
        panel.rotation.y = s === -1 ? Math.PI : 0;
        yard.add(panel);
        box(yard, framing, 1.2, .22, .28, x, 3.34, face);
        box(yard, hot, 1.08, .095, .15, x, 3.32, face + s * .15);
        floorMark(yard, glow, 5.8, 7, x, face + s * 2.45, 0.019);
        const side = x + s * (w / 2 + .016);
        box(yard, rib, .08, .83, 3.9, side, 3.04, z);
        box(yard, glass, .10, .58, 3.61, side + s * .025, 3.04, z);
        for (let j = -2; j < 3; j += 1) box(yard, framing, .12, .75, .050, side + s * .075, 3.04, z + j * .77);
      }
    } else {
      box(yard, style === 'barrier' ? stone : framing, w, h, d, x, y, z);
      box(yard, style === 'barrier' ? dirtyBase : roofing, w + .025, .11, d + .025, x, h - .055, z);
      for (const s of [-1, 1]) {
        for (let i = 0; i < (style === 'barrier' ? 5 : 3); i += 1) {
          box(yard, style === 'barrier' ? amber : rib, style === 'barrier' ? .16 : .10, .34, .028,
            x - w / 2 + .30 + i * ((w - .60) / (style === 'barrier' ? 4 : 2)), h - .31, z + s * (d / 2 + .014));
        }
      }
    }
  }

  for (const [i, z] of [-17.7, -0.2, 16.8].entries()) {
    for (const side of [-1, 1]) {
      const x = side * 20.36;
      box(yard, rib, .20, 6.8, .20, x, 3.4, z);
      box(yard, framing, 1.75, .13, .15, x - side * .65, 6.72, z);
      box(yard, rib, .61, .31, .59, x - side * 1.32, 6.54, z);
      box(yard, hot, .56, .03, .50, x - side * 1.32, 6.37, z);
      floorMark(yard, glow, 10, 12, x - side * 6.1, z + (i - 1) * 1.6, 0.02);
    }
  }
  buildSkyline(yard, framing, wall, roofing, rib, amber, hot);
  return batch(yard);
}

function buildCargo(yard: THREE.Group, prop: ArenaObstacle, material: Material, rib: Material, trim: Material, accent: Material): void {
  const { x, y, z, width: w, height: h, depth: d } = prop;
  box(yard, material, w, h, d, x, y, z);
  for (const s of [-1, 1]) {
    const countZ = Math.floor(d / .43);
    for (let j = 1; j < countZ; j += 1) {
      box(yard, material, .080, h - .29, .096, x + s * (w / 2 + .014), y, z - d / 2 + j * d / countZ);
    }
    const countX = Math.floor(w / .43);
    for (let j = 1; j < countX; j += 1) {
      box(yard, material, .096, h - .29, .080, x - w / 2 + j * w / countX, y, z + s * (d / 2 + .014));
    }
    box(yard, rib, w + .055, .14, d + .055, x, y + s * (h / 2 - .073), z);
    for (const i of [-1, 1]) {
      box(yard, trim, .14, h, .14, x + s * (w / 2 - .033), y, z + i * (d / 2 - .033));
      const doorZ = z + s * (d / 2 + .054);
      box(yard, trim, .078, h - .34, .052, x + i * w * .22, y, doorZ);
      box(yard, accent, .24, .093, .057, x + i * w * .22, y - .10, doorZ + s * .012);
    }
  }
}

function buildSkyline(yard: THREE.Group, steel: Material, concrete: Material, dark: Material, rib: Material, yellow: Material, hot: THREE.Material): void {
  for (const [x, z, height, radius] of [[-29, -22, 11, 3.8], [-26, -34, 15, 2.2], [24, -35, 12, 2.8], [-32, 6, 9, 4.3], [29, 14, 12, 2.4], [-30, 35, 13, 2.6]]) {
    tube(yard, concrete, radius, radius, height, x, height / 2, z);
    tube(yard, steel, radius * .72, radius + .09, .63, x, height + .30, z);
    for (const fraction of [.23, .51, .79, .98]) tube(yard, dark, radius + .09, radius + .09, .145, x, height * fraction, z);
    tube(yard, rib, .28, .32, 1.6, x, height + 1.08, z);
  }
  for (const [x, z, height] of [[-17, -44, 24], [-12, -47, 18], [24, 32, 23], [29, 34, 16]]) {
    tube(yard, steel, .68, 1.18, height, x, height / 2, z);
    tube(yard, dark, .88, .88, .55, x, height - .29, z);
    tube(yard, hot, .10, .15, .18, x, height + .12, z);
  }
  for (const side of [-1, 1]) {
    const x = side * 22.2;
    const z = side * 17.7;
    const other = -side * 6.6;
    const guide = box(yard, yellow, Math.abs(x - other) + 1.0, .42, .59, (x + other) / 2, 11.7, z);
    guide.rotation.z = side * .045;
    box(yard, dark, .47, 11.6, .52, x, 5.8, z);
    box(yard, yellow, .50, .47, .65, other, 11.65 + side * .32, z);
    box(yard, rib, .055, 3.1, .06, other, 9.96, z);
    box(yard, yellow, .28, .3, .23, other, 8.4, z);
  }
}

function rangeLabel(label: string): THREE.MeshBasicMaterial {
  const [canvas, ctx] = textureCanvas(128);
  ctx.fillStyle = '#162629';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = '#638283';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 8, 118, 112);
  ctx.fillStyle = '#f8db90';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 81px monospace';
  ctx.fillText(label, 64, 64);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshBasicMaterial({ map });
}

function rangeTargetFace(): THREE.MeshBasicMaterial {
  const [canvas, ctx] = textureCanvas(256);
  const colors = ['#25393c', '#e6d4a1', '#3d5557', '#eadab4', '#e89148', '#ffecc3'];
  for (const [i, radius] of [128, 118, 96, 75, 54, 23].entries()) {
    ctx.fillStyle = colors[i];
    ctx.beginPath();
    ctx.arc(128, 128, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = '#5f432e';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(113, 128);
  ctx.lineTo(143, 128);
  ctx.moveTo(128, 113);
  ctx.lineTo(128, 143);
  ctx.stroke();
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshBasicMaterial({ map });
}

function makeRangeDummy(label: string, shadow: THREE.Material): RangeDummy {
  const group = new THREE.Group();
  const segments = new THREE.Group();
  const enamel = mat(0xd9a25c, undefined, .24);
  const graphite = mat(0x34484b, undefined, .32);
  const joints = mat(0x768482, undefined, .42);
  const face = new THREE.Mesh(new THREE.SphereGeometry(.155, 12, 8), enamel);
  face.position.set(0, 1.65, 0);
  face.scale.z = .94;
  segments.add(face);
  box(segments, graphite, .21, .053, .101, 0, 1.662, -.107);
  box(segments, joints, .102, .06, .10, 0, 1.49, 0);
  box(segments, enamel, .445, .336, .274, 0, 1.304, 0);
  box(segments, graphite, .364, .195, .243, 0, .995, 0);
  box(segments, joints, .245, .084, .22, 0, .899, 0);
  for (const side of [-1, 1]) {
    const arm = side * .296;
    box(segments, joints, .106, .093, .172, arm, 1.399, 0);
    box(segments, graphite, .126, .211, .17, arm, 1.254, 0);
    box(segments, enamel, .125, .179, .171, arm, 1.048, .006);
    const leg = side * .121;
    box(segments, graphite, .186, .313, .193, leg, .648, 0);
    box(segments, joints, .124, .104, .161, leg, .458, 0);
    box(segments, enamel, .171, .316, .183, leg, .248, 0);
    box(segments, graphite, .196, .104, .254, leg, .071, -.024);
  }
  const tag = new THREE.Mesh(new THREE.PlaneGeometry(.153, .123), rangeLabel(label));
  tag.rotation.y = Math.PI;
  tag.position.set(0, 1.343, -.139);
  segments.add(tag);
  const model = batch(segments);
  group.add(model);
  floorMark(group, shadow, 1.3, 1.11, 0, .06, .016);

  const health = new THREE.Group();
  health.position.y = 1.94;
  group.add(health);
  box(health, new THREE.MeshBasicMaterial({ color: 0x18292d }), .53, .057, .015, 0, 0, 0);
  const material = new THREE.MeshBasicMaterial({ color: 0x8fe1c5, toneMapped: false });
  const healthFill = box(health, material, .49, .027, .011, 0, 0, .011);
  return { group, model, health, healthFill, material, flash: 0 };
}

function buildRange(soft: THREE.Texture, lampTexture: THREE.Texture) {
  const group = new THREE.Group();
  const place = new THREE.Group();
  const asphalt = surface('ground');
  asphalt.repeat.set(5, 9);
  const concrete = mat(0x6d7d7b, surface('cement'));
  const quayside = mat(0x384c50, surface('metal'), .31);
  const trim = mat(0x25383a, undefined, .24);
  const paint = mat(0xe2ad60);
  const divider = mat(0x80a19b);
  const lamp = new THREE.MeshBasicMaterial({ color: 0xffe3a9, toneMapped: false });
  const shadow = new THREE.MeshBasicMaterial({ map: soft, transparent: true, opacity: .66, depthWrite: false });
  const glow = new THREE.MeshBasicMaterial({ color: 0xe2a050, map: lampTexture, transparent: true, opacity: .32, depthWrite: false, blending: THREE.AdditiveBlending });
  const minX = Math.min(...rangeWalls.map((wall) => wall.x - wall.width / 2));
  const maxX = Math.max(...rangeWalls.map((wall) => wall.x + wall.width / 2));
  const minZ = Math.min(...rangeWalls.map((wall) => wall.z - wall.depth / 2));
  const maxZ = Math.max(...rangeWalls.map((wall) => wall.z + wall.depth / 2));
  const centerZ = (minZ + maxZ) / 2;
  const roomWidth = maxX - minX;
  const roomDepth = maxZ - minZ;
  const floor = floorMark(place, mat(0x657371, asphalt), roomWidth, roomDepth, (minX + maxX) / 2, centerZ, 0);
  floor.receiveShadow = true;

  for (const wall of rangeWalls) {
    const isSide = wall.depth > roomDepth / 2;
    const isEnd = wall.width > roomWidth / 2;
    box(place, isSide || isEnd ? concrete : quayside, wall.width, wall.height, wall.depth, wall.x, wall.y, wall.z);
    box(place, trim, wall.width + .035, .09, wall.depth + .035, wall.x, wall.y + wall.height / 2 - .06, wall.z);
    if (isSide || isEnd) {
      box(place, trim, wall.width + .035, .42, wall.depth + .035, wall.x, .21, wall.z);
      box(place, divider, wall.width + .045, .073, wall.depth + .045, wall.x, .57, wall.z);
    }
    if (isEnd && wall.z < centerZ) {
      for (let x = minX + .75; x < maxX - .5; x += .77) {
        box(place, quayside, .65, 2.3, .054, x, 1.78, wall.z + wall.depth / 2 + .028);
      }
    }
  }
  for (const x of [-5.75, -1.25, 1.25, 5.75]) {
    for (let z = minZ + 1.9; z < maxZ - 1; z += 3.1) floorMark(place, divider, .045, 1.8, x, z, .009);
  }
  for (const z of [rangeBoards[0].z + 8.4, rangeBoards[0].z + 1.45, rangeBoards[1].z + 1.25, rangeBoards[3].z + .9]) {
    floorMark(place, paint, roomWidth - 1.25, .079, 0, z, .013);
  }
  for (const nearX of [minX + .46, maxX - .46]) {
    for (const z of [minZ + 4, centerZ - 1.4, maxZ - 4.5]) {
      const direction = nearX < 0 ? 1 : -1;
      box(place, quayside, .14, 3.54, .19, nearX, 1.77, z);
      box(place, trim, .98, .17, .36, nearX + direction * .52, 3.2, z);
      box(place, lamp, .63, .031, .25, nearX + direction * .65, 3.107, z);
      floorMark(place, glow, 7.6, 8.2, nearX + direction * 2.6, z, .023);
    }
  }
  const backMarker = new THREE.Mesh(new THREE.PlaneGeometry(.72, .72), sign('R'));
  backMarker.position.set(2, 3.17, minZ + .72);
  place.add(backMarker);

  const face = rangeTargetFace();
  const rimOff = new THREE.Color(0x405c60);
  const rimHit = new THREE.Color(0xff994b);
  const signals = new Map<string, RangeSignal>();
  for (const [i, board] of rangeBoards.entries()) {
    const { x, y, z, radius, id } = board;
    const material = new THREE.MeshBasicMaterial({ color: rimOff, toneMapped: false });
    const rim = tube(group, material, radius * 1.075, radius * 1.075, .074, x, y, z - .038);
    rim.rotation.x = Math.PI / 2;
    const disc = new THREE.Mesh(new THREE.CircleGeometry(radius, 32), face);
    disc.position.set(x, y, z + .002);
    group.add(disc);
    box(place, trim, .086, y - radius - .04, .114, x, (y - radius) / 2, z - .067);
    box(place, quayside, .46, .052, .28, x, .03, z - .066);
    const marker = new THREE.Mesh(new THREE.PlaneGeometry(.235, .177), rangeLabel(String(i + 1).padStart(2, '0')));
    marker.position.set(x, y - radius - .135, z + .002);
    place.add(marker);
    signals.set(id, { material, flash: 0 });
  }
  group.add(batch(place));
  const dummies = new Map<string, RangeDummy>(rangeDummies.map(({ id }, i) => [id, makeRangeDummy(String(i + 1).padStart(2, '0'), shadow)]));
  for (const dummy of dummies.values()) {
    dummy.group.visible = false;
    group.add(dummy.group);
  }
  return { group, dummies, signals, rimOff, rimHit };
}

function canvasWeave() {
  const [canvas, ctx] = textureCanvas(256);
  ctx.fillStyle = '#d9d9d9';
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 4) {
    for (let x = 0; x < 256; x += 4) {
      ctx.fillStyle = '#eeeeee';
      ctx.fillRect(x, y, 3, 3);
      ctx.fillStyle = '#c7c7c7';
      ctx.fillRect(x + (y % 8 ? 2 : 0), y, 1, 3);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function equipment() {
  const chipped = surface('metal');
  const weave = canvasWeave();
  return {
    steel: mat(0x4e575a, chipped, .37),
    edge: mat(0x1e272c, chipped, .32),
    body: mat(0x626d6c, chipped, .18),
    grip: mat(0x70452f, chipped, .10),
    glove: mat(0x464e50, weave),
    lining: mat(0x21272a),
    sleeve: mat(0x545a50, weave),
    blade: mat(0x96a6b1, undefined, .52),
    bladeEdge: mat(0xe2ebe4, undefined, .28),
    accent: mat(0xe0a65b, chipped, .12),
  };
}

type Equipment = ReturnType<typeof equipment>;

function rifle(materials: Equipment) {
  const { steel, edge, body, grip, accent } = materials;
  const parts = new THREE.Group();
  box(parts, steel, .117, .104, .41, 0, .02, .040);
  box(parts, edge, .100, .032, .356, 0, .084, .07);
  box(parts, body, .126, .039, .251, 0, -.018, .115);
  box(parts, grip, .101, .082, .222, 0, -.007, -.267);
  box(parts, grip, .080, .042, .192, 0, .052, -.269);
  const barrel = tube(parts, edge, .018, .018, .37, 0, .047, -.481);
  barrel.rotation.x = Math.PI / 2;
  const end = tube(parts, steel, .027, .027, .072, 0, .047, -.654);
  end.rotation.x = Math.PI / 2;
  box(parts, steel, .035, .081, .042, 0, .087, -.514);
  box(parts, edge, .045, .028, .065, 0, .123, -.515);
  box(parts, edge, .056, .024, .074, 0, .106, .14);
  box(parts, accent, .014, .013, .039, 0, .12, .14);
  const butt = box(parts, grip, .085, .093, .36, 0, -.03, .389);
  butt.rotation.x = -.08;
  box(parts, edge, .086, .101, .028, 0, -.046, .561);
  const handle = box(parts, grip, .068, .168, .091, 0, -.129, .183);
  handle.rotation.x = -.26;
  const magazineParts = new THREE.Group();
  const upperMagazine = box(magazineParts, edge, .063, .167, .119, 0, -.076, -.016);
  upperMagazine.rotation.x = -.23;
  const lowerMagazine = box(magazineParts, steel, .065, .151, .124, 0, -.205, -.051);
  lowerMagazine.rotation.x = -.44;
  for (const side of [-1, 1]) {
    box(parts, body, .009, .066, .19, side * .052, .012, .001);
    for (let i = 0; i < 3; i += 1) box(parts, edge, .008, .033, .024, side * .051, .006, -.244 + i * .034);
  }
  const group = batch(parts);
  const magazine = batch(magazineParts);
  magazine.position.set(0, -.05, -.065);
  group.add(magazine);
  return { group, magazine };
}

function knife(materials: Equipment): THREE.Group {
  const parts = new THREE.Group();
  const blade = new THREE.Shape();
  blade.moveTo(-.032, 0);
  blade.quadraticCurveTo(-.037, .15, -.018, .203);
  blade.lineTo(.019, .268);
  blade.lineTo(.026, .162);
  blade.lineTo(.026, 0);
  blade.closePath();
  const bladeMesh = new THREE.Mesh(new THREE.ExtrudeGeometry(blade, {
    depth: .009, bevelEnabled: true, bevelThickness: .003, bevelSize: .0015, bevelSegments: 1,
  }), materials.blade);
  bladeMesh.rotation.x = -Math.PI / 2;
  bladeMesh.position.set(0, 0, -.083);
  parts.add(bladeMesh);
  const edge = new THREE.Shape();
  edge.moveTo(-.032, .012);
  edge.quadraticCurveTo(-.037, .15, -.018, .203);
  edge.lineTo(.019, .268);
  edge.lineTo(-.005, .2);
  edge.quadraticCurveTo(-.024, .135, -.021, .012);
  edge.closePath();
  const edgeMesh = new THREE.Mesh(new THREE.ShapeGeometry(edge), materials.bladeEdge);
  edgeMesh.rotation.x = -Math.PI / 2;
  edgeMesh.position.set(0, .0125, -.083);
  parts.add(edgeMesh);
  const fuller = new THREE.Shape();
  fuller.moveTo(.003, .023);
  fuller.lineTo(.003, .156);
  fuller.lineTo(.014, .202);
  fuller.lineTo(.014, .023);
  const groove = new THREE.Mesh(new THREE.ShapeGeometry(fuller), materials.steel);
  groove.rotation.x = -Math.PI / 2;
  groove.position.set(0, .0125, -.083);
  parts.add(groove);
  box(parts, materials.edge, .098, .037, .019, -.006, .005, -.078);
  box(parts, materials.body, .043, .038, .155, 0, .003, .009);
  box(parts, materials.edge, .052, .048, .018, 0, .003, .088);
  box(parts, materials.accent, .022, .009, .017, .004, .029, .079);
  return batch(parts);
}

function addGripHand(parent: THREE.Group, materials: Equipment): void {
  const parts = new THREE.Group();
  const { glove, lining } = materials;
  glovePad(parts, glove, new THREE.Vector3(.045, -.123, .195), .044, .07, .074);
  glovePad(parts, lining, new THREE.Vector3(.022, -.134, .226), .055, .061, .042);
  for (let i = 0; i < 3; i++) {
    const y = -.114 - .027 * i;
    gloveFinger(parts, glove, .014, [
      new THREE.Vector3(.059, y, .184),
      new THREE.Vector3(.046, y, .133),
      new THREE.Vector3(.012, y, .121),
      new THREE.Vector3(-.035, y, .132),
      new THREE.Vector3(-.043, y, .169),
    ]);
  }
  gloveFinger(parts, glove, .014, [
    new THREE.Vector3(.061, -.089, .166), new THREE.Vector3(.048, -.082, .107),
    new THREE.Vector3(.012, -.085, .083), new THREE.Vector3(-.01, -.092, .102),
  ]);
  gloveFinger(parts, glove, .019, [
    new THREE.Vector3(.026, -.095, .229), new THREE.Vector3(-.034, -.079, .215),
    new THREE.Vector3(-.052, -.075, .163), new THREE.Vector3(-.045, -.08, .138),
  ]);
  const arm = sleeve(parts, materials);
  positionForearm(arm, new THREE.Vector3(.17, -.31, .59), new THREE.Vector3(.043, -.132, .223), new THREE.Vector3());
  parent.add(batch(parts));
}

function supportGlove({ glove, lining, accent }: Equipment) {
  const parts = new THREE.Group();
  glovePad(parts, glove, new THREE.Vector3(.003, 0, .002), .043, .049, .078);
  glovePad(parts, lining, new THREE.Vector3(.036, -.007, 0), .049, .029, .067);
  gloveFinger(parts, glove, .019, [
    new THREE.Vector3(-.012, -.005, .043), new THREE.Vector3(-.027, .035, .007),
    new THREE.Vector3(-.008, .062, -.032), new THREE.Vector3(-.003, .071, -.080),
  ]);
  for (let i = 0; i < 4; i++) {
    const z = -.052 + .031 * i;
    gloveFinger(parts, glove, .016 - i * .0006, [
      new THREE.Vector3(.012, -.009, z),
      new THREE.Vector3(.060, -.003, z - .003),
      new THREE.Vector3(.11, .004, z),
      new THREE.Vector3(.125, .036, z),
      new THREE.Vector3(.123, .074 - i * .009, z - .005),
    ]);
    glovePatch(parts, lining, .018, .042, .024, -.029, .001, z);
  }
  glovePatch(parts, accent, .008, .009, .024, -.041, .016, .014);
  return batch(parts);
}

type Pose = readonly [x: number, y: number, z: number, pitch: number, yaw: number, roll: number];
type Keyframe = readonly [time: number, pose: Pose];

const readyRifle: Pose = [0, 0, 0, 0, 0, 0];
const readyHand: Pose = [-.064, -.058, -.272, 0, 0, 0];
const magazineGrip: Pose = [-.076, -.207, -.105, 0, 0, 0];
const grabMagazine = .22;
const stowMagazine = .44;
const raiseMagazine = .51;
const seatMagazine = .67;

const reloadRifle: readonly Keyframe[] = [
  [0, readyRifle],
  [.19, [-.085, .156, -.215, .22, .24, -.36]],
  [.46, [-.10, .17, -.238, .195, .28, -.43]],
  [seatMagazine, [-.096, .164, -.218, .205, .255, -.38]],
  [.713, [-.096, .139, -.20, .157, .25, -.315]],
  [.79, [-.069, .119, -.137, .19, .18, -.25]],
  [.93, [.009, .004, .006, -.018, -.017, .024]],
  [1, readyRifle],
];

const reloadHand: readonly Keyframe[] = [
  [0, readyHand],
  [.07, [-.072, -.077, -.226, .02, 0, -.03]],
  [grabMagazine, magazineGrip],
  [.35, [-.155, -.454, -.05, .36, .14, -.21]],
  [stowMagazine, [-.263, -.661, .021, .42, -.09, -.37]],
  [raiseMagazine, [-.343, -.626, -.018, -.17, -.22, .32]],
  [.59, [-.242, -.365, -.154, -.15, -.24, .25]],
  [seatMagazine, magazineGrip],
  [.72, magazineGrip],
  [.874, [-.083, -.071, -.258, -.04, .02, .05]],
  [.95, readyHand],
  [1, readyHand],
];

function samplePose(track: readonly Keyframe[], progress: number): Pose {
  let next = 1;
  while (next < track.length - 1 && progress > track[next][0]) next += 1;
  const [start, from] = track[next - 1];
  const [end, to] = track[next];
  const blend = THREE.MathUtils.smoothstep(progress, start, end);
  const { lerp } = THREE.MathUtils;
  return [
    lerp(from[0], to[0], blend), lerp(from[1], to[1], blend), lerp(from[2], to[2], blend),
    lerp(from[3], to[3], blend), lerp(from[4], to[4], blend), lerp(from[5], to[5], blend),
  ];
}

function firstPersonRifle(materials: Equipment) {
  const { group, magazine } = rifle(materials);
  addGripHand(group, materials);

  const hand = new THREE.Group();
  const glove = supportGlove(materials);
  hand.add(glove);
  const forearm = sleeve(group, materials);
  const carriedMagazine = magazine.clone();
  carriedMagazine.position.x -= magazineGrip[0];
  carriedMagazine.position.y -= magazineGrip[1];
  carriedMagazine.position.z -= magazineGrip[2];
  carriedMagazine.visible = false;
  hand.add(carriedMagazine);
  group.add(hand);

  return {
    group, magazine, carriedMagazine, hand, glove, forearm,
    elbow: new THREE.Vector3(-.291, -.352, .237),
    wrist: new THREE.Vector3(), armDirection: new THREE.Vector3(),
  };
}

const knifeSwingMs = 410;
const weaponSwitchMs = 320;
const readyKnife: Pose = [0, 0, 0, 1.21, .10, -.46];
const readyFreeHand: Pose = [0, 0, 0, .19, -.68, -.57];
const knifeSwing: readonly Keyframe[] = [
  [0, readyKnife],
  [.105, [.043, -.021, .032, 1.34, -.35, -.26]],
  [.30, [-.21, .080, -.084, .38, 1.04, .62]],
  [.46, [-.315, .025, -.035, -.09, 1.44, .37]],
  [.73, [-.095, -.030, .022, .79, .48, -.19]],
  [.90, [.008, .005, -.007, 1.27, .06, -.50]],
  [1, readyKnife],
];
const freeHandSwing: readonly Keyframe[] = [
  [0, readyFreeHand],
  [.21, [-.02, -.008, .022, .08, -.72, -.48]],
  [.50, [-.059, -.055, .062, -.16, -.84, -.39]],
  [.82, [.005, -.012, .01, .13, -.64, -.59]],
  [1, readyFreeHand],
];

function glovePad(parent: THREE.Group, material: Material, center: THREE.Vector3, x: number, y: number, z: number) {
  const pad = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), material);
  pad.scale.set(x, y, z);
  pad.position.copy(center);
  parent.add(pad);
  return pad;
}

function glovePatch(parent: THREE.Group, material: Material, width: number, height: number, depth: number,
  x: number, y: number, z: number) {
  const radius = Math.min(width, height, depth) * .42;
  const patch = new THREE.Mesh(new RoundedBoxGeometry(width, height, depth, 2, radius), material);
  patch.position.set(x, y, z);
  parent.add(patch);
  return patch;
}

function gloveFinger(parent: THREE.Group, material: Material, radius: number, joints: THREE.Vector3[]) {
  const curve = new THREE.CatmullRomCurve3(joints);
  const geometry = new THREE.TubeGeometry(curve, 16, radius, 8);
  const positions = geometry.getAttribute('position');
  const center = new THREE.Vector3();
  const point = new THREE.Vector3();
  // Slightly taper the finger and narrow the material at the bends.
  const profile = [1, 1, 1, 1, 1.02, 1.02, .96, .89, .97, .98, .95, .93, .84, .89, .9, .87, .83];
  for (let ring = 0; ring < profile.length; ring++) {
    curve.getPointAt(ring / (profile.length - 1), center);
    for (let segment = 0; segment <= 8; segment++) {
      const index = ring * 9 + segment;
      point.fromBufferAttribute(positions, index).sub(center).multiplyScalar(profile[ring]).add(center);
      positions.setXYZ(index, point.x, point.y, point.z);
    }
  }
  geometry.computeVertexNormals();
  parent.add(new THREE.Mesh(geometry, material));
  const tip = radius * .83;
  glovePad(parent, material, joints[joints.length - 1], tip, tip, tip);
}

function firstPersonKnife(materials: Equipment) {
  const group = new THREE.Group();
  const grip = knife(materials);
  const { glove, lining } = materials;
  const gripPieces = new THREE.Group();
  // In grip space the guard is at negative Z and the camera faces the palm.
  glovePad(gripPieces, lining, new THREE.Vector3(.034, .008, .008), .048, .048, .072);
  glovePad(gripPieces, glove, new THREE.Vector3(.04, .042, .021), .047, .037, .056);
  for (let i = 0; i < 4; i += 1) {
    const z = -.045 + i * .03;
    const radius = .0158 - .00035 * i;
    gloveFinger(gripPieces, glove, radius, [
      new THREE.Vector3(.034, -.019, z),
      new THREE.Vector3(-.02, -.029, z),
      new THREE.Vector3(-.036, -.005, z),
      new THREE.Vector3(-.029, .026, z + .003),
      new THREE.Vector3(.005, .033, z + .006),
    ]);
    const patch = glovePatch(gripPieces, lining, .027, .009, .018, -.022, .041, z + .004);
    patch.rotation.z = .32;
  }
  gloveFinger(gripPieces, glove, .019, [
    new THREE.Vector3(.056, .042, .017),
    new THREE.Vector3(.045, .058, -.018),
    new THREE.Vector3(.02, .057, -.038),
    new THREE.Vector3(-.014, .05, -.029),
  ]);
  grip.add(batch(gripPieces));

  const freeHandPieces = new THREE.Group();
  glovePad(freeHandPieces, glove, new THREE.Vector3(0, 0, .008), .065, .036, .079);
  glovePatch(freeHandPieces, lining, .076, .015, .053, -.005, .029, .008);
  glovePatch(freeHandPieces, materials.accent, .022, .005, .008, -.018, .036, .019);
  gloveFinger(freeHandPieces, glove, .018, [
    new THREE.Vector3(.019, .001, .028),
    new THREE.Vector3(.051, -.005, .001),
    new THREE.Vector3(.075, .006, -.024),
    new THREE.Vector3(.086, .019, -.045),
  ]);
  for (let i = 0; i < 4; i += 1) {
    const x = -.041 + i * .027;
    const reach = [.09, .115, .13, .12][i];
    gloveFinger(freeHandPieces, glove, .013 + i * .0006, [
      new THREE.Vector3(x * .8, 0, -.018),
      new THREE.Vector3(x, .013, -.056),
      new THREE.Vector3(x * 1.2, .009, -reach * .87),
      new THREE.Vector3(x * 1.18, -.039 + i * .01, -reach),
    ]);
    const knuckle = glovePatch(freeHandPieces, lining, .022, .013, .032, x, .024, -.058);
    knuckle.rotation.y = -x * 3;
  }
  const freeHand = batch(freeHandPieces);
  group.add(grip, freeHand);

  return {
    group, grip, freeHand,
    rightForearm: sleeve(group, materials),
    leftForearm: sleeve(group, materials),
    rightElbow: new THREE.Vector3(.43, -.375, -.135),
    leftElbow: new THREE.Vector3(-.42, -.36, -.16),
    wrist: new THREE.Vector3(), armDirection: new THREE.Vector3(),
  };
}

function sleeve(parent: THREE.Group, materials: Equipment) {
  const arm = new THREE.Group();
  function section(material: Material, profile: [number, number][]) {
    const geometry = new THREE.LatheGeometry(profile.map(([radius, y]) => new THREE.Vector2(radius, y)), 20);
    // Space the weave by actual sleeve length, including the tight folds at the wrist.
    const { uv, position } = geometry.attributes;
    for (let i = 0; i < position.count; i++) uv.setY(i, position.getY(i) + .5);
    arm.add(new THREE.Mesh(geometry, material));
  }
  section(materials.lining, [[0, -.50], [.046, -.50], [.053, -.476], [.054, -.435]]);
  section(materials.glove, [[.054, -.435], [.057, -.43], [.058, -.386], [.055, -.38]]);
  section(materials.lining, [[.055, -.38], [.055, -.355]]);
  section(materials.sleeve, [
    [.055, -.355], [.06, -.33], [.056, -.30], [.064, -.26], [.061, -.20], [.065, -.15], [.073, .5],
  ]);
  parent.add(arm);
  return arm;
}

function positionForearm(forearm: THREE.Object3D, elbow: THREE.Vector3, wrist: THREE.Vector3, direction: THREE.Vector3): void {
  forearm.position.copy(elbow).lerp(wrist, .5);
  direction.subVectors(elbow, wrist);
  forearm.scale.y = direction.length() + .067;
  forearm.quaternion.setFromUnitVectors(up, direction.normalize());
}

const legSegmentLength = .39;
const standingLegHeight = 2 * legSegmentLength * Math.cos(.14);

function renderCrouch(previous: number | null, player: PlayerView, dt: number): number {
  const target = crouchAmount(player);
  if (previous === null) return target;
  // Several simulation ticks can finish during one dropped frame.
  const maxStep = 11 * Math.min(dt, 1 / 30);
  return THREE.MathUtils.clamp(target, previous - maxStep, previous + maxStep);
}

function buildAvatar(materials: Equipment) {
  const group = new THREE.Group();
  const upperBody = new THREE.Group();
  const torso = new THREE.Group();
  const legs = [];
  const arms = [new THREE.Group(), new THREE.Group()];
  const dark = materials.edge;
  const undersuit = mat(0x50524c);
  const armor = mat(0x626954);
  const protection = mat(0x847450);
  const visor = mat(0x253c47, undefined, .46);
  box(torso, undersuit, .35, .24, .226, 0, .974, 0);
  box(torso, armor, .444, .387, .261, 0, 1.242, .008);
  box(torso, protection, .373, .199, .098, 0, 1.261, -.139);
  box(torso, materials.accent, .308, .054, .024, 0, 1.332, -.197);
  box(torso, dark, .302, .269, .115, 0, 1.269, .148);
  box(torso, dark, .192, .092, .169, 0, 1.471, 0);
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(.159, 12, 8), protection);
  helmet.position.set(0, 1.644, .004);
  helmet.scale.set(.99, 1.03, 1.06);
  torso.add(helmet);
  box(torso, visor, .231, .072, .092, 0, 1.654, -.132);
  box(torso, materials.accent, .223, .019, .102, 0, 1.696, -.126);
  box(torso, undersuit, .204, .059, .133, 0, 1.563, -.081);
  upperBody.add(batch(torso));
  for (let i = 0; i < 2; i += 1) {
    const side = i === 0 ? -1 : 1;
    const thigh = new THREE.Group();
    const shin = new THREE.Group();
    const boot = new THREE.Group();
    const arm = arms[i];
    const thighPieces = new THREE.Group();
    const shinPieces = new THREE.Group();
    const armPieces = new THREE.Group();
    box(thighPieces, undersuit, .191, .376, .214, 0, -.22, .005);
    box(shinPieces, armor, .165, .225, .199, 0, -.122, .028);
    box(shinPieces, protection, .154, .126, .056, 0, -.018, -.086);
    box(shinPieces, armor, .153, .24, .185, 0, -.200, .007);
    box(boot, dark, .168, .134, .303, 0, .048, -.030);
    boot.position.y = -legSegmentLength;
    shin.position.y = -legSegmentLength;
    shin.add(batch(shinPieces), boot);
    thigh.add(batch(thighPieces), shin);
    thigh.position.set(side * .121, .80, 0);
    legs.push({ thigh, shin, boot });

    box(armPieces, armor, .144, .229, .172, 0, -.105, 0);
    box(armPieces, protection, .171, .104, .191, 0, -.038, 0);
    const elbow = box(armPieces, undersuit, .122, .143, .245, -side * .026, -.239, -.091);
    elbow.rotation.x = .18;
    box(armPieces, dark, .106, .103, .101, -side * .074, -.234, -.225);
    arm.add(batch(armPieces));
    arm.position.set(side * .286, 1.389, -.028);
    group.add(thigh);
    upperBody.add(arm);
  }
  const heldRifle = rifle(materials).group;
  const heldKnife = knife(materials);
  heldRifle.scale.setScalar(.68);
  heldRifle.position.set(.151, 1.197, -.294);
  heldKnife.scale.setScalar(.65);
  heldKnife.position.set(.195, 1.12, -.274);
  upperBody.add(heldRifle, heldKnife);
  group.add(upperBody);
  group.traverse((object) => {
    if (object instanceof THREE.Mesh) object.castShadow = true;
  });
  return { group, upperBody, legs, arms, heldRifle, heldKnife };
}

export class ArenaView {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly world = new THREE.Scene();
  private readonly foreground = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(69, 1, .055, 150);
  private readonly weaponCamera = new THREE.PerspectiveCamera(57, 1, .035, 5);
  private readonly light = new THREE.DirectionalLight(0xffd4ac, 2.3);
  private readonly yard: THREE.Group;
  private range: ReturnType<typeof buildRange> | null = null;
  private rangeActive = false;
  private readonly rifle: ReturnType<typeof firstPersonRifle>;
  private readonly knife: ReturnType<typeof firstPersonKnife>;
  private readonly avatar: ReturnType<typeof buildAvatar>;
  private readonly avatarShadow: THREE.Mesh;
  private readonly flare: THREE.Sprite;
  private readonly flashTexture = softTexture(false);
  private readonly tracerGeometry = new THREE.PlaneGeometry(1, 1);
  private readonly tracerMaterial = new THREE.MeshBasicMaterial({
    map: tracerTexture(), transparent: true, depthWrite: false, toneMapped: false,
  });
  private readonly tracerHeadMaterial = new THREE.SpriteMaterial({
    map: this.flashTexture, color: 0xffc574, blending: THREE.AdditiveBlending,
    transparent: true, depthWrite: false, toneMapped: false,
  });
  private readonly tracers = new Map<number, Tracer>();
  private readonly tracerTail = new THREE.Vector3();
  private readonly tracerAxis = new THREE.Vector3();
  private readonly tracerSide = new THREE.Vector3();
  private readonly tracerNormal = new THREE.Vector3();
  private readonly tracerBasis = new THREE.Matrix4();
  private readonly sparks: Spark[] = [];
  private width = 0;
  private height = 0;
  private quality: 'low' | 'high' = 'high';
  private elapsed = 0;
  private rifleFireAt = -Infinity;
  private knifeAttackAt: number | null = null;
  private knifeDraw = 0;
  private lastWeaponTime: number | null = null;
  private lastReloadPose: number | null = null;
  private recoilScale = 1;
  private rifleKick: { offset: AimOffset; firedAt: number } | null = null;
  private opponentRecoil = 0;
  private fall = 0;
  private localCrouch: number | null = null;
  private opponentCrouch: number | null = null;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly touchDevice: boolean) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: touchDevice, powerPreference: 'high-performance', alpha: false });
    this.renderer.autoClear = false;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.26;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.world.fog = new THREE.FogExp2(0x798b97, .011);
    this.yard = buildYard(softTexture(true), this.flashTexture);
    this.world.add(sky(), this.yard);
    this.world.add(new THREE.HemisphereLight(0xbacde8, 0x726553, 2.05));
    this.world.add(new THREE.AmbientLight(0xe0d8c8, .54));
    this.light.position.set(-30, 31, -33);
    this.light.castShadow = true;
    this.light.shadow.mapSize.set(768, 768);
    this.light.shadow.camera.left = -26;
    this.light.shadow.camera.right = 26;
    this.light.shadow.camera.top = 31;
    this.light.shadow.camera.bottom = -31;
    this.light.shadow.camera.far = 99;
    this.light.shadow.bias = -.0008;
    this.light.shadow.normalBias = .025;
    this.world.add(this.light);
    const fill = new THREE.DirectionalLight(0xb8cfe1, 1.1);
    fill.position.set(22, 12, 28);
    this.world.add(fill);

    const gear = equipment();
    this.avatar = buildAvatar(gear);
    this.world.add(this.avatar.group);
    this.avatarShadow = floorMark(this.world, new THREE.MeshBasicMaterial({
      map: softTexture(true), transparent: true, depthWrite: false, opacity: .66,
    }), 1.65, 1.37, 0, 0, .025);
    this.rifle = firstPersonRifle(gear);
    this.knife = firstPersonKnife(gear);
    this.foreground.add(this.rifle.group, this.knife.group);
    this.foreground.add(new THREE.HemisphereLight(0xcbd9e7, 0x72604e, 2.2));
    this.foreground.add(new THREE.AmbientLight(0xffe5cf, .90));
    const weaponLight = new THREE.DirectionalLight(0xffdbb2, 1.8);
    weaponLight.position.set(-1.5, 2.5, 1.3);
    this.foreground.add(weaponLight);
    this.flare = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.flashTexture, color: 0xffb969, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false,
    }));
    this.flare.position.set(0, .047, -.69);
    this.rifle.group.add(this.flare);
    this.setQuality('high');
  }

  setQuality(quality: 'low' | 'high'): void {
    if (this.renderer.shadowMap.enabled !== (quality === 'high')) {
      this.renderer.shadowMap.enabled = quality === 'high';
      this.renderer.shadowMap.needsUpdate = true;
      this.world.traverse((object) => {
        if (object instanceof THREE.Mesh && !Array.isArray(object.material)) object.material.needsUpdate = true;
      });
    }
    this.quality = quality;
    this.width = 0;
  }

  setRange(active: boolean): void {
    if (active === this.rangeActive) return;
    if (active && !this.range) {
      this.range = buildRange(softTexture(true), this.flashTexture);
      this.world.add(this.range.group);
    }
    this.rangeActive = active;
    this.yard.visible = !active;
    if (this.range) this.range.group.visible = active;
    if (!active) this.recoilScale = 1;
    this.resetEffects();
  }

  setRecoilScale(scale: number): void {
    const next = Number.isFinite(scale) ? THREE.MathUtils.clamp(scale, 0, 3) : 1;
    if (next !== this.recoilScale) this.rifleKick = null;
    this.recoilScale = next;
  }

  cueLocalFire(weapon: Weapon, now = performance.now()): void {
    if (weapon === 'knife') {
      this.knifeAttackAt = now;
      return;
    }
    this.rifleFireAt = now;
  }

  shot(event: ShotEvent, local: boolean, now = performance.now()): void {
    if (!local) this.opponentRecoil = 1;
    if (event.weapon !== 'rifle') return;
    if (local) this.rifleKick = { offset: event.recoil, firedAt: now };
    // Older servers omit flight progress. Only show their confirmed impacts.
    if (!this.rangeActive && event.traveled === undefined) return;
    const direction = new THREE.Vector3(event.direction.x, event.direction.y, event.direction.z);
    const origin = new THREE.Vector3(event.origin.x, event.origin.y, event.origin.z);
    let muzzleOffset: THREE.Vector3 | null = null;
    if (this.rangeActive) {
      const right = new THREE.Vector3().crossVectors(direction, up).normalize();
      muzzleOffset = new THREE.Vector3().crossVectors(right, direction).multiplyScalar(-.18).addScaledVector(right, .24);
    }
    const confirmedDistance = event.traveled ?? null;
    const limit = confirmedDistance ?? event.range;
    const start = Math.min(limit, local ? .80 : .58);
    const trail = new THREE.Mesh(this.tracerGeometry, this.tracerMaterial.clone());
    const head = new THREE.Sprite(this.tracerHeadMaterial);
    this.removeTracer(event.projectileId);
    this.world.add(trail, head);
    this.tracers.set(event.projectileId, {
      trail, head, origin, direction, muzzleOffset, start, speed: event.speed, range: event.range,
      length: THREE.MathUtils.clamp(event.speed * .05, .75, 5.4),
      distance: Math.min(limit, start + .28), confirmedDistance, fade: null, updatedAt: now,
    });
  }

  syncProjectiles(projectiles: readonly ProjectileProgress[], playing: boolean): void {
    if (!this.tracers.size) return;
    const progress = new Map(projectiles.map(({ projectileId, traveled }) => [projectileId, traveled]));
    for (const [id, tracer] of this.tracers) {
      if (tracer.confirmedDistance === null || tracer.fade !== null) continue;
      if (playing) {
        // Impact events arrive before snapshots that omit the projectile.
        tracer.confirmedDistance = progress.get(id) ?? tracer.range;
      } else {
        tracer.range = tracer.confirmedDistance;
      }
    }
  }

  impact(event: ImpactEvent, now = performance.now()): void {
    const tracer = this.tracers.get(event.projectileId);
    if (tracer) {
      const distance = this.tracerAxis.set(event.point.x, event.point.y, event.point.z).sub(tracer.origin).dot(tracer.direction);
      tracer.distance = THREE.MathUtils.clamp(distance, 0, tracer.range);
      if (tracer.confirmedDistance !== null) tracer.confirmedDistance = tracer.distance;
      tracer.fade = tracerFadeSeconds;
      tracer.updatedAt = now;
    }
    if (this.rangeActive && this.range && event.targetId) {
      const signal = this.range.signals.get(event.targetId) ?? this.range.dummies.get(event.targetId);
      if (signal) signal.flash = .24;
    }
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.flashTexture, color: event.targetId ? 0xffb674 : 0xffdeac,
      opacity: .8, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    sprite.position.set(event.point.x, event.point.y, event.point.z);
    const size = event.targetId ? .43 : .26;
    sprite.scale.setScalar(size);
    this.world.add(sprite);
    this.sparks.push({ sprite, life: .18, size });
  }

  resetEffects(): void {
    for (const id of this.tracers.keys()) this.removeTracer(id);
    for (const spark of this.sparks) this.removeSpark(spark);
    this.sparks.length = 0;
    this.rifleFireAt = -Infinity;
    this.knifeAttackAt = null;
    this.knifeDraw = 0;
    this.lastWeaponTime = null;
    this.lastReloadPose = null;
    this.rifleKick = null;
    this.opponentRecoil = 0;
    this.fall = 0;
    this.localCrouch = this.opponentCrouch = null;
    if (this.range) {
      for (const signal of this.range.signals.values()) signal.flash = 0;
      for (const dummy of this.range.dummies.values()) dummy.flash = 0;
    }
  }

  render(
    local: PlayerView | null, opponent: PlayerView | null, dt: number, now: number,
    rangeActors: readonly PlayerView[] = [], reloadProgress: number | null = null,
  ) {
    this.elapsed += dt;
    this.resize();
    if (this.width < 2 || this.height < 2) return;
    this.updateActor(this.rangeActive ? null : opponent, dt);
    this.updateEffects(dt);

    if (local) {
      const movement = Math.min(Math.hypot(local.vx, local.vz) / 5, 1);
      const breathing = Math.sin(this.elapsed * 6.3) * movement;
      this.localCrouch = renderCrouch(this.localCrouch, local, dt);
      const eye = eyePosition(local, this.localCrouch);
      this.camera.position.set(eye.x, eye.y, eye.z);
      this.camera.rotation.set(local.pitch, local.yaw, 0, 'YXZ');
      this.updateWeapons(local, movement, breathing, reloadProgress, now);
    } else {
      this.localCrouch = null;
      this.camera.position.set(15.8, 5.35, 19.2);
      this.camera.lookAt(-3.1, 3.2, -12);
    }
    if (this.rangeActive) this.updateRange(rangeActors, dt);
    this.updateTracers(now);

    this.renderer.clear();
    this.renderer.render(this.world, this.camera);
    if (local && local.hp > 0) {
      this.renderer.clearDepth();
      this.renderer.render(this.foreground, this.weaponCamera);
      if (local.weapon === 'rifle') {
        const focalLength = this.height * this.camera.projectionMatrix.elements[5] / 2;
        const kick = this.rifleKick;
        const offset = kick ? recoverRecoil(kick.offset, now - kick.firedAt) : null;
        return { x: (offset?.x ?? 0) * focalLength, y: -(offset?.y ?? 0) * focalLength, spread: rifleSpread(local) * focalLength };
      }
    }
  }

  private updateRange(actors: readonly PlayerView[], dt: number): void {
    const range = this.range;
    if (!range) return;
    for (const signal of range.signals.values()) {
      signal.flash = Math.max(0, signal.flash - dt);
      signal.material.color.lerpColors(range.rimOff, range.rimHit, signal.flash / .24);
    }
    for (const [id, dummy] of range.dummies) {
      const player = actors.find((actor) => actor.id === id);
      dummy.group.visible = Boolean(player);
      if (!player) continue;
      dummy.flash = Math.max(0, dummy.flash - dt);
      dummy.group.position.set(player.x, 0, player.z);
      dummy.model.rotation.y = player.yaw;
      dummy.model.rotation.x = THREE.MathUtils.damp(dummy.model.rotation.x, player.hp > 0 ? 0 : .70, 16, dt);
      dummy.model.position.y = THREE.MathUtils.damp(dummy.model.position.y, player.hp > 0 ? 0 : -.26, 16, dt);
      dummy.health.visible = player.hp > 0;
      dummy.health.quaternion.copy(this.camera.quaternion);
      const fill = THREE.MathUtils.clamp(player.hp / 100, 0, 1);
      dummy.healthFill.scale.x = fill;
      dummy.healthFill.position.x = (fill - 1) * .245;
      dummy.material.color.setHex(dummy.flash ? 0xffa65c : fill > .34 ? 0x8fe1c5 : 0xffba71);
    }
  }

  private resize(): void {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    if (w < 2 || h < 2) return;
    const dpr = window.devicePixelRatio || 1;
    const highPixelRatioCap = this.touchDevice ? 2 : 1.35;
    const scale = this.quality === 'high' ? Math.min(dpr, highPixelRatioCap) : Math.min(dpr * .76, 1);
    this.renderer.setPixelRatio(scale);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = this.weaponCamera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.weaponCamera.updateProjectionMatrix();
  }

  private updateActor(player: PlayerView | null, dt: number): void {
    const { group, upperBody, legs, arms, heldRifle, heldKnife } = this.avatar;
    group.visible = this.avatarShadow.visible = Boolean(player?.connected);
    if (!player?.connected) {
      this.opponentCrouch = null;
      return;
    }
    this.fall = THREE.MathUtils.damp(this.fall, player.hp > 0 ? 0 : 1, 12, dt);
    this.opponentCrouch = renderCrouch(this.opponentCrouch, player, dt);
    const drop = CROUCH_DROP * this.opponentCrouch;
    const legHeight = standingLegHeight - drop;
    const kneeBend = Math.acos(legHeight / (2 * legSegmentLength));
    upperBody.position.y = -drop;
    const speed = Math.min(Math.hypot(player.vx, player.vz) / 4.0, 1);
    group.position.set(player.x, .0 + (1 - this.fall) * Math.abs(Math.sin(this.elapsed * 10)) * speed * .014, player.z);
    group.rotation.set(0, player.yaw, this.fall * 1.56, 'YXZ');
    this.avatarShadow.position.set(player.x, .025, player.z);
    const stride = Math.sin(this.elapsed * 10) * speed * .48 * (1 - this.fall);
    for (const [index, { thigh, shin, boot }] of legs.entries()) {
      thigh.position.y = .02 + legHeight;
      thigh.rotation.x = kneeBend + (index === 0 ? stride : -stride);
      shin.rotation.x = -2 * kneeBend;
      boot.rotation.x = kneeBend;
    }
    arms[0].rotation.x = player.pitch * -.28 - stride * .16;
    arms[1].rotation.x = player.pitch * -.35 + stride * .18 + this.opponentRecoil * .22;
    heldRifle.visible = player.weapon === 'rifle';
    heldKnife.visible = player.weapon === 'knife';
    heldRifle.rotation.x = player.pitch;
    heldRifle.position.z = -.294 + this.opponentRecoil * .045;
    heldKnife.rotation.x = player.pitch - this.opponentRecoil * .53;
  }

  private updateWeapons(local: PlayerView, movement: number, breathing: number, reloadProgress: number | null, now: number): void {
    // A reversible timeline lets a quick second switch pick up from the current pose.
    const drawingKnife = local.weapon === 'knife';
    const elapsed = Math.max(0, now - (this.lastWeaponTime ?? now));
    this.lastWeaponTime = now;
    const rifleAge = Math.max(0, now - this.rifleFireAt) / 1000;
    const flashTime = Math.max(0, .075 - rifleAge);
    const attacking = drawingKnife ? this.knifeAttackAt !== null : flashTime > 0;
    const step = elapsed / (attacking ? 100 : weaponSwitchMs);
    this.knifeDraw = THREE.MathUtils.clamp(this.knifeDraw + (drawingKnife ? step : -step), 0, 1);
    const lower = THREE.MathUtils.smoothstep(this.knifeDraw, 0, .42);
    if (!drawingKnife || lower === 1) this.lastReloadPose = reloadProgress;
    const x = Math.min(this.camera.aspect * .20, .325);
    const sway = Math.cos(this.elapsed * 5.8) * movement * .014;
    const rifleRecoil = Math.exp(-18 * rifleAge) * this.recoilScale;
    const { group, hand, magazine, carriedMagazine, forearm, elbow, wrist, armDirection } = this.rifle;
    group.visible = lower < 1;
    this.knife.group.visible = this.knifeDraw > .20;
    if (group.visible) {
      const progress = THREE.MathUtils.clamp(this.lastReloadPose ?? 1, 0, 1);
      const [px, py, pz, pitch, yaw, roll] = this.lastReloadPose === null ? readyRifle : samplePose(reloadRifle, progress);
      group.position.set(x + sway + px + .09 * lower, -.271 + breathing * .016 + py + rifleRecoil * .016 - .54 * lower, -.475 + pz + .067 * rifleRecoil);
      group.rotation.set(.025 + rifleRecoil * .09 + pitch - .69 * lower, -.048 + yaw, -.032 + roll - .22 * lower);

      const [hx, hy, hz, handPitch, handYaw, handRoll] = this.lastReloadPose === null ? readyHand : samplePose(reloadHand, progress);
      hand.position.set(hx, hy, hz);
      hand.rotation.set(handPitch, handYaw, handRoll);
      // Turn the support palm from the horizontal fore-end onto the magazine.
      const grasp = THREE.MathUtils.smoothstep(progress, .07, grabMagazine)
        - THREE.MathUtils.smoothstep(progress, .72, .874);
      this.rifle.glove.rotation.x = grasp * 1.38;
      wrist.set(-.012, -.027, .056).applyQuaternion(this.rifle.glove.quaternion)
        .applyQuaternion(hand.quaternion).add(hand.position);
      positionForearm(forearm, elbow, wrist, armDirection);

      magazine.visible = progress < grabMagazine || progress >= seatMagazine;
      carriedMagazine.visible = !magazine.visible && (progress < stowMagazine || progress >= raiseMagazine);
    }
    if (this.knife.group.visible) this.updateKnife(sway, breathing, now);
    if (!drawingKnife && !this.knife.group.visible) this.knifeAttackAt = null;
    this.flare.visible = flashTime > 0;
    this.flare.scale.setScalar(.12 + .22 * flashTime / .075);
    this.flare.material.opacity = flashTime > .03 ? 1 : .55;
  }

  private updateKnife(sway: number, breathing: number, now: number): void {
    if (this.knifeAttackAt !== null && now - this.knifeAttackAt >= knifeSwingMs) this.knifeAttackAt = null;
    const progress = this.knifeAttackAt === null ? 1 : Math.max(0, (now - this.knifeAttackAt) / knifeSwingMs);
    const [x, y, z, pitch, yaw, roll] = progress === 1 ? readyKnife : samplePose(knifeSwing, progress);
    const [lx, ly, lz, leftPitch, leftYaw, leftRoll] = progress === 1 ? readyFreeHand : samplePose(freeHandSwing, progress);
    const { grip, freeHand, leftForearm, rightForearm, leftElbow, rightElbow, wrist, armDirection } = this.knife;
    const spread = Math.min(this.weaponCamera.aspect * .137, .265);
    const draw = (this.knifeDraw - .20) / .80;
    const low = (1 - draw) ** 2;
    const arc = Math.sin(draw * Math.PI) * (1 - draw);
    const settle = Math.sin(draw * 2 * Math.PI) * (1 - draw);
    const idle = Math.sin(now * .003) * .004;
    grip.position.set(spread + sway + x + .115 * low - .10 * arc,
      -.196 + breathing * .014 + y + idle - .41 * low + .10 * arc,
      -.596 + z + .08 * low - .046 * arc);
    grip.rotation.set(pitch - .93 * low - .37 * settle + idle, yaw + .8 * arc, roll + .68 * low - .47 * arc, 'YXZ');
    wrist.set(.047, .052, .032).applyQuaternion(grip.quaternion).add(grip.position);
    positionForearm(rightForearm, rightElbow, wrist, armDirection);

    freeHand.position.set(-spread + sway + lx - .05 * low, -.206 - breathing * .012 + ly - idle - .26 * low, -.59 + lz);
    freeHand.rotation.set(leftPitch - .27 * low, leftYaw + .24 * arc, leftRoll, 'YXZ');
    wrist.set(-.009, -.01, .060).applyQuaternion(freeHand.quaternion).add(freeHand.position);
    positionForearm(leftForearm, leftElbow, wrist, armDirection);
  }

  private updateEffects(dt: number): void {
    this.opponentRecoil = THREE.MathUtils.damp(this.opponentRecoil, 0, 16, dt);
    for (let i = this.sparks.length - 1; i >= 0; i -= 1) {
      const spark = this.sparks[i];
      spark.life -= dt;
      if (spark.life <= 0) {
        this.removeSpark(spark);
        this.sparks.splice(i, 1);
      } else {
        spark.sprite.material.opacity = spark.life * 4.5;
        spark.sprite.scale.setScalar(spark.size * (1.5 - spark.life * 2.8));
      }
    }
  }

  private updateTracers(now: number): void {
    const { tracerTail: tail, tracerAxis: axis, tracerSide: side, tracerNormal: normal } = this;
    for (const [id, tracer] of this.tracers) {
      const dt = Math.max(0, now - tracer.updatedAt) / 1000;
      tracer.updatedAt = Math.max(now, tracer.updatedAt);
      if (tracer.fade === null) {
        tracer.distance = Math.min(tracer.confirmedDistance ?? tracer.range, tracer.distance + tracer.speed * dt);
        if (tracer.distance === tracer.range) tracer.fade = tracerFadeSeconds;
      } else {
        tracer.fade -= dt;
        if (tracer.fade <= 0) {
          this.removeTracer(id);
          continue;
        }
      }

      const { trail, head, origin, direction, muzzleOffset, start, distance, fade } = tracer;
      const tailDistance = Math.max(start, distance - tracer.length);
      head.visible = fade === null && distance > 0;
      head.position.copy(origin).addScaledVector(direction, distance);
      if (muzzleOffset && head.visible) head.position.addScaledVector(muzzleOffset, Math.max(0, 1 - (distance - start) / 6));
      head.scale.setScalar(THREE.MathUtils.clamp(head.position.distanceTo(this.camera.position) * .018, .10, .32));
      tail.copy(origin).addScaledVector(direction, tailDistance);
      if (muzzleOffset) tail.addScaledVector(muzzleOffset, Math.max(0, 1 - (tailDistance - start) / 6));

      trail.position.lerpVectors(tail, head.position, .5);
      axis.subVectors(head.position, tail);
      normal.subVectors(this.camera.position, trail.position);
      side.crossVectors(axis, normal);
      trail.visible = distance > tailDistance && side.lengthSq() > 1e-10;
      if (!trail.visible) continue;

      const length = axis.length();
      const width = THREE.MathUtils.clamp(normal.length() * .017, .11, .34);
      axis.divideScalar(length);
      side.normalize();
      normal.crossVectors(side, axis);
      trail.quaternion.setFromRotationMatrix(this.tracerBasis.makeBasis(side, axis, normal));
      trail.scale.set(width, length, 1);
      trail.material.opacity = (fade ?? tracerFadeSeconds) / tracerFadeSeconds;
    }
  }

  private removeTracer(id: number): void {
    const tracer = this.tracers.get(id);
    if (tracer) {
      this.world.remove(tracer.trail, tracer.head);
      tracer.trail.material.dispose();
      this.tracers.delete(id);
    }
  }

  private removeSpark(spark: Spark): void {
    this.world.remove(spark.sprite);
    spark.sprite.material.dispose();
  }
}
