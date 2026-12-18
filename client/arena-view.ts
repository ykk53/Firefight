import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { obstacles, type ArenaObstacle } from '../shared/arena';
import { recoverRecoil, rifleSpread } from '../shared/combat';
import { EYE_HEIGHT, type AimOffset, type ImpactEvent, type PlayerView, type ShotEvent, type Weapon } from '../shared/protocol';
import { rangeBoards, rangeDummies, rangeWalls } from '../shared/range';

type Material = THREE.MeshStandardMaterial;
type Parent = THREE.Group | THREE.Scene;
type Projectile = { mesh: THREE.Mesh; position: THREE.Vector3; direction: THREE.Vector3; speed: number; remaining: number };
type Spark = { sprite: THREE.Sprite; life: number; size: number };
type RangeSignal = { material: THREE.MeshBasicMaterial; flash: number };
type RangeDummy = RangeSignal & { group: THREE.Group; model: THREE.Group; health: THREE.Group; healthFill: THREE.Mesh };

const forward = new THREE.Vector3(0, 0, 1);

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

function mat(color: number, map?: THREE.Texture, metalness = 0.05): Material {
  return new THREE.MeshStandardMaterial({ color, map: map ?? null, metalness: metalness * .65, roughness: 0.84 });
}

function box(parent: Parent, material: THREE.Material, w: number, h: number, d: number, x: number, y: number, z: number): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

function tube(parent: Parent, material: THREE.Material, top: number, bottom: number, h: number, x: number, y: number, z: number): THREE.Mesh {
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

function equipment() {
  const chipped = surface('metal');
  return {
    steel: mat(0x4e575a, chipped, .37),
    edge: mat(0x1e272c, chipped, .32),
    body: mat(0x626d6c, chipped, .18),
    grip: mat(0x70452f, chipped, .10),
    leather: mat(0x262d2e),
    fabric: mat(0x50534a),
    blade: mat(0xadb5b1, chipped, .52),
    accent: mat(0xe0a65b, chipped, .12),
  };
}

type Equipment = ReturnType<typeof equipment>;

function rifle(materials: Equipment): THREE.Group {
  const { steel, edge, body, grip, accent } = materials;
  const parts = new THREE.Group();
  box(parts, steel, .15, .135, .41, 0, .02, .040);
  box(parts, edge, .124, .044, .356, 0, .105, .07);
  box(parts, body, .162, .055, .251, 0, -.018, .115);
  box(parts, grip, .13, .113, .222, 0, -.012, -.267);
  box(parts, grip, .105, .056, .192, 0, .057, -.269);
  const barrel = tube(parts, edge, .023, .023, .37, 0, .047, -.481);
  barrel.rotation.x = Math.PI / 2;
  const end = tube(parts, steel, .034, .034, .072, 0, .047, -.654);
  end.rotation.x = Math.PI / 2;
  box(parts, steel, .045, .091, .042, 0, .095, -.514);
  box(parts, edge, .061, .035, .065, 0, .136, -.515);
  box(parts, edge, .075, .033, .074, 0, .135, .14);
  box(parts, accent, .017, .013, .039, 0, .156, .14);
  const butt = box(parts, grip, .107, .117, .36, 0, -.03, .389);
  butt.rotation.x = -.08;
  box(parts, edge, .108, .125, .028, 0, -.046, .561);
  const handle = box(parts, grip, .078, .177, .097, 0, -.138, .183);
  handle.rotation.x = -.26;
  const upperMagazine = box(parts, edge, .075, .177, .13, 0, -.126, -.081);
  upperMagazine.rotation.x = -.23;
  const lowerMagazine = box(parts, steel, .077, .165, .135, 0, -.268, -.116);
  lowerMagazine.rotation.x = -.44;
  for (const side of [-1, 1]) {
    box(parts, body, .012, .084, .19, side * .067, .012, .001);
    for (let i = 0; i < 3; i += 1) box(parts, edge, .010, .042, .024, side * .067, .006, -.244 + i * .034);
  }
  return batch(parts);
}

function knife(materials: Equipment): THREE.Group {
  const parts = new THREE.Group();
  const blade = new THREE.Shape();
  blade.moveTo(-.041, .00);
  blade.lineTo(-.049, .15);
  blade.lineTo(-.020, .31);
  blade.lineTo(.052, .18);
  blade.lineTo(.052, .00);
  blade.closePath();
  const bladeMesh = new THREE.Mesh(new THREE.ExtrudeGeometry(blade, { depth: .018, bevelEnabled: true, bevelSegments: 1, bevelThickness: .006, bevelSize: .004 }), materials.blade);
  bladeMesh.rotation.x = -Math.PI / 2;
  bladeMesh.position.set(0, 0, -.106);
  parts.add(bladeMesh);
  box(parts, materials.edge, .145, .037, .044, 0, .01, -.103);
  box(parts, materials.grip, .075, .065, .202, 0, .005, .02);
  for (let i = 0; i < 5; i += 1) box(parts, materials.leather, .079, .068, .011, 0, .005, -.059 + i * .037);
  return batch(parts);
}

function hands(parent: THREE.Group, materials: Equipment, withSupport: boolean): void {
  const parts = new THREE.Group();
  const forearm = box(parts, materials.fabric, .144, .134, .53, .048, -.155, .39);
  forearm.rotation.set(.20, -.14, .08);
  const palm = box(parts, materials.leather, .115, .116, .139, .035, -.093, .16);
  palm.rotation.z = -.20;
  box(parts, materials.body, .046, .022, .092, .066, -.036, .15);
  if (withSupport) {
    const support = box(parts, materials.fabric, .15, .139, .56, -.18, -.24, -.026);
    support.rotation.set(-.23, .38, -.02);
    const glove = box(parts, materials.leather, .14, .095, .147, -.074, -.076, -.235);
    glove.rotation.set(.14, .12, -.43);
  }
  parent.add(batch(parts));
}

function buildAvatar(materials: Equipment) {
  const group = new THREE.Group();
  const torso = new THREE.Group();
  const legs = [new THREE.Group(), new THREE.Group()];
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
  group.add(batch(torso));
  for (let i = 0; i < 2; i += 1) {
    const side = i === 0 ? -1 : 1;
    const leg = legs[i];
    const arm = arms[i];
    const legPieces = new THREE.Group();
    const armPieces = new THREE.Group();
    box(legPieces, undersuit, .191, .426, .214, 0, -.245, .005);
    box(legPieces, armor, .165, .225, .199, 0, -.512, .028);
    box(legPieces, protection, .154, .126, .056, 0, -.408, -.086);
    box(legPieces, dark, .168, .134, .303, 0, -.732, -.030);
    box(legPieces, armor, .153, .24, .185, 0, -.590, .007);
    leg.add(batch(legPieces));
    leg.position.set(side * .121, .80, 0);

    box(armPieces, armor, .144, .229, .172, 0, -.105, 0);
    box(armPieces, protection, .171, .104, .191, 0, -.038, 0);
    const elbow = box(armPieces, undersuit, .122, .143, .245, -side * .026, -.239, -.091);
    elbow.rotation.x = .18;
    box(armPieces, dark, .106, .103, .101, -side * .074, -.234, -.225);
    arm.add(batch(armPieces));
    arm.position.set(side * .286, 1.389, -.028);
    group.add(leg, arm);
  }
  const heldRifle = rifle(materials);
  const heldKnife = knife(materials);
  heldRifle.scale.setScalar(.68);
  heldRifle.position.set(.151, 1.197, -.294);
  heldKnife.scale.setScalar(.65);
  heldKnife.position.set(.195, 1.12, -.274);
  group.add(heldRifle, heldKnife);
  group.traverse((object) => {
    if (object instanceof THREE.Mesh) object.castShadow = true;
  });
  return { group, legs, arms, heldRifle, heldKnife };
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
  private readonly rifle: THREE.Group;
  private readonly knife: THREE.Group;
  private readonly avatar: ReturnType<typeof buildAvatar>;
  private readonly avatarShadow: THREE.Mesh;
  private readonly flare: THREE.Sprite;
  private readonly flashTexture = softTexture(false);
  private readonly tracerGeometry = new THREE.BoxGeometry(.021, .021, 1);
  private readonly tracerMaterial = new THREE.MeshBasicMaterial({ color: 0xffcf86, transparent: true, opacity: .87, toneMapped: false });
  private readonly tracers = new Map<number, Projectile>();
  private readonly sparks: Spark[] = [];
  private width = 0;
  private height = 0;
  private quality: 'low' | 'high' = 'high';
  private elapsed = 0;
  private recoil = 0;
  private recoilScale = 1;
  private rifleKick: { offset: AimOffset; firedAt: number } | null = null;
  private flashTime = 0;
  private opponentRecoil = 0;
  private fall = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', alpha: false });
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
    this.rifle = rifle(gear);
    this.knife = knife(gear);
    hands(this.rifle, gear, true);
    hands(this.knife, gear, false);
    this.foreground.add(this.rifle, this.knife);
    this.foreground.add(new THREE.HemisphereLight(0xcbd9e7, 0x72604e, 2.2));
    this.foreground.add(new THREE.AmbientLight(0xffe5cf, .90));
    const weaponLight = new THREE.DirectionalLight(0xffdbb2, 1.8);
    weaponLight.position.set(-1.5, 2.5, 1.3);
    this.foreground.add(weaponLight);
    this.flare = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.flashTexture, color: 0xffb969, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false,
    }));
    this.flare.position.set(0, .047, -.69);
    this.rifle.add(this.flare);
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

  cueLocalFire(weapon: Weapon): void {
    this.recoil = 1;
    if (weapon === 'rifle') this.flashTime = .075;
  }

  shot(event: ShotEvent, local: boolean, now = performance.now()): void {
    if (!local) this.opponentRecoil = 1;
    if (event.weapon !== 'rifle') return;
    if (local && event.recoil) this.rifleKick = { offset: event.recoil, firedAt: now };
    const direction = new THREE.Vector3(event.direction.x, event.direction.y, event.direction.z);
    const position = new THREE.Vector3(event.origin.x, event.origin.y, event.origin.z);
    const mesh = new THREE.Mesh(this.tracerGeometry, this.tracerMaterial);
    if (local) position.addScaledVector(direction, .72);
    mesh.position.copy(position);
    mesh.quaternion.setFromUnitVectors(forward, direction);
    mesh.scale.z = local ? .52 : .95;
    this.world.add(mesh);
    this.tracers.set(event.projectileId, { mesh, position, direction, speed: event.speed, remaining: event.range });
  }

  impact(event: ImpactEvent): void {
    this.removeTracer(event.projectileId);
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
    this.recoil = 0;
    this.rifleKick = null;
    this.flashTime = 0;
    this.opponentRecoil = 0;
    this.fall = 0;
    if (this.range) {
      for (const signal of this.range.signals.values()) signal.flash = 0;
      for (const dummy of this.range.dummies.values()) dummy.flash = 0;
    }
  }

  render(local: PlayerView | null, opponent: PlayerView | null, dt: number, now: number, rangeActors: readonly PlayerView[] = []) {
    this.elapsed += dt;
    this.resize();
    if (this.width < 2 || this.height < 2) return;
    this.updateActor(this.rangeActive ? null : opponent, dt);
    this.updateEffects(dt);

    if (local) {
      const movement = Math.min(Math.hypot(local.vx, local.vz) / 5, 1);
      const breathing = Math.sin(this.elapsed * 6.3) * movement;
      this.camera.position.set(local.x, EYE_HEIGHT, local.z);
      this.camera.rotation.set(local.pitch, local.yaw, 0, 'YXZ');
      this.updateWeapons(local, movement, breathing);
    } else {
      this.camera.position.set(15.8, 5.35, 19.2);
      this.camera.lookAt(-3.1, 3.2, -12);
    }
    if (this.rangeActive) this.updateRange(rangeActors, dt);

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
    const scale = this.quality === 'high' ? Math.min(dpr, 1.35) : Math.min(dpr * .76, 1);
    this.renderer.setPixelRatio(scale);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = this.weaponCamera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.weaponCamera.updateProjectionMatrix();
  }

  private updateActor(player: PlayerView | null, dt: number): void {
    const { group, legs, arms, heldRifle, heldKnife } = this.avatar;
    group.visible = this.avatarShadow.visible = Boolean(player?.connected);
    if (!player) return;
    this.fall = THREE.MathUtils.damp(this.fall, player.hp > 0 ? 0 : 1, 12, dt);
    const speed = Math.min(Math.hypot(player.vx, player.vz) / 4.0, 1);
    group.position.set(player.x, .0 + (1 - this.fall) * Math.abs(Math.sin(this.elapsed * 10)) * speed * .014, player.z);
    group.rotation.set(0, player.yaw, this.fall * 1.56, 'YXZ');
    this.avatarShadow.position.set(player.x, .025, player.z);
    const stride = Math.sin(this.elapsed * 10) * speed * .48 * (1 - this.fall);
    legs[0].rotation.x = stride;
    legs[1].rotation.x = -stride;
    arms[0].rotation.x = player.pitch * -.28 - stride * .16;
    arms[1].rotation.x = player.pitch * -.35 + stride * .18 + this.opponentRecoil * .22;
    heldRifle.visible = player.weapon === 'rifle';
    heldKnife.visible = player.weapon === 'knife';
    heldRifle.rotation.x = player.pitch;
    heldRifle.position.z = -.294 + this.opponentRecoil * .045;
    heldKnife.rotation.x = player.pitch - this.opponentRecoil * .53;
  }

  private updateWeapons(local: PlayerView, movement: number, breathing: number): void {
    const x = Math.min(this.camera.aspect * .20, .325);
    const sway = Math.cos(this.elapsed * 5.8) * movement * .014;
    const lift = local.reloading ? -.16 : 0;
    const rifleRecoil = this.recoil * this.recoilScale;
    this.rifle.visible = local.weapon === 'rifle';
    this.knife.visible = local.weapon === 'knife';
    this.rifle.position.set(x + sway, -.285 + breathing * .016 + lift + rifleRecoil * .016, -.44 + .067 * rifleRecoil);
    this.rifle.rotation.set(.025 + rifleRecoil * .09 - lift * .9, -.048, -.032);
    this.knife.position.set(x + sway, -.284 + breathing * .014, -.43 + .045 * this.recoil);
    this.knife.rotation.set(.13 - this.recoil * .64, -.24, -.12 - this.recoil * .26);
    this.flare.visible = this.flashTime > 0;
    this.flare.scale.setScalar(.12 + .22 * this.flashTime / .075);
    this.flare.material.opacity = this.flashTime > .03 ? 1 : .55;
  }

  private updateEffects(dt: number): void {
    this.recoil = THREE.MathUtils.damp(this.recoil, 0, 18, dt);
    this.opponentRecoil = THREE.MathUtils.damp(this.opponentRecoil, 0, 16, dt);
    this.flashTime = Math.max(0, this.flashTime - dt);
    for (const [id, tracer] of this.tracers) {
      const traveled = tracer.speed * dt;
      tracer.remaining -= traveled;
      if (tracer.remaining <= 0) this.removeTracer(id);
      else {
        tracer.position.addScaledVector(tracer.direction, traveled);
        tracer.mesh.position.copy(tracer.position);
      }
    }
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

  private removeTracer(id: number): void {
    const projectile = this.tracers.get(id);
    if (projectile) {
      this.world.remove(projectile.mesh);
      this.tracers.delete(id);
    }
  }

  private removeSpark(spark: Spark): void {
    this.world.remove(spark.sprite);
    spark.sprite.material.dispose();
  }
}
