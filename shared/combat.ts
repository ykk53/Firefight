import { obstacles, type Box } from './arena';
import { CROUCH_DROP, EYE_HEIGHT, type AimOffset, type HitZone, type PlayerMotion, type PlayerView, type ShotEvent, type Vector } from './protocol';
import { crouchAmount, MOVE_SPEED } from './simulation';

type Hit = { fraction: number; targetId: string | null; zone: HitZone | null };
type HitBox = Box & { zone: HitZone };
type KnifeHit = Hit & { point: Vector; damage: number };

const upperHitBoxes: HitBox[] = [
  { x: 0, y: 1.65, z: 0, width: 0.31, height: 0.32, depth: 0.3, zone: 'head' },
  { x: 0, y: 1.30, z: 0, width: 0.46, height: 0.37, depth: 0.31, zone: 'chest' },
  { x: 0, y: 0.99, z: 0, width: 0.38, height: 0.25, depth: 0.29, zone: 'abdomen' },
  { x: -0.30, y: 1.19, z: 0, width: 0.15, height: 0.49, depth: 0.22, zone: 'limbs' },
  { x: 0.30, y: 1.19, z: 0, width: 0.15, height: 0.49, depth: 0.22, zone: 'limbs' },
];
const standingHitBoxes: HitBox[] = [
  ...upperHitBoxes,
  { x: -0.12, y: 0.46, z: 0, width: 0.21, height: 0.86, depth: 0.24, zone: 'limbs' },
  { x: 0.12, y: 0.46, z: 0, width: 0.21, height: 0.86, depth: 0.24, zone: 'limbs' },
];
const crouchingHitBoxes: HitBox[] = [
  ...upperHitBoxes.map((box) => ({ ...box, y: box.y - CROUCH_DROP })),
  { x: -0.12, y: 0.185, z: -0.16, width: 0.21, height: 0.31, depth: 0.56, zone: 'limbs' },
  { x: 0.12, y: 0.185, z: -0.16, width: 0.21, height: 0.31, depth: 0.56, zone: 'limbs' },
];

function playerHitBoxes(amount: number): readonly HitBox[] {
  if (amount === 0) return standingHitBoxes;
  if (amount === 1) return crouchingHitBoxes;
  return standingHitBoxes.map((from, index) => {
    const to = crouchingHitBoxes[index];
    return {
      ...from,
      y: from.y + (to.y - from.y) * amount,
      z: from.z + (to.z - from.z) * amount,
      height: from.height + (to.height - from.height) * amount,
      depth: from.depth + (to.depth - from.depth) * amount,
    };
  });
}

const axes = [
  ['x', 'width'],
  ['y', 'height'],
  ['z', 'depth'],
] as const;

export const zoneDamage: Record<HitZone, number> = { head: 100, chest: 34, abdomen: 30, limbs: 22 };

const knifeAimCosine = Math.cos(24 * Math.PI / 180);
const knifeRearCosine = Math.cos(Math.PI / 4);
const centered = { x: 0, y: 0 };
const recoilRecoveryMs = 260;
const horizontalKick = [.006, .011, .014, -.011, -.017, -.009, .012, .017];

export function eyePosition(player: PlayerMotion, amount = crouchAmount(player)): Vector {
  return { x: player.x, y: EYE_HEIGHT - CROUCH_DROP * amount, z: player.z };
}

export function aimDirection(player: PlayerMotion, offset: AimOffset = centered): Vector {
  // Offsets are slopes along the camera's right and up axes.
  const sinYaw = Math.sin(player.yaw);
  const cosYaw = Math.cos(player.yaw);
  const sinPitch = Math.sin(player.pitch);
  const cosPitch = Math.cos(player.pitch);
  const forward = cosPitch - offset.y * sinPitch;
  const length = Math.hypot(1, offset.x, offset.y);
  return {
    x: (-sinYaw * forward + cosYaw * offset.x) / length,
    y: (sinPitch + cosPitch * offset.y) / length,
    z: (-cosYaw * forward - sinYaw * offset.x) / length,
  };
}

export function rifleSpread(player: PlayerMotion): number {
  const speed = Math.min(1, Math.hypot(player.vx, player.vz) / MOVE_SPEED);
  const standingMultiplier = 1.10;
  const crouchedMultiplier = 1.30;
  const multiplier = standingMultiplier + (crouchedMultiplier - standingMultiplier) * crouchAmount(player);
  return .072 * speed ** 2 * multiplier;
}

export function recoverRecoil(recoil: AimOffset, elapsedMs: number): AimOffset {
  if (elapsedMs >= recoilRecoveryMs) return centered;
  const remaining = 1 - Math.max(0, elapsedMs) / recoilRecoveryMs;
  return { x: recoil.x * remaining, y: recoil.y * remaining };
}

export class RifleRecoil {
  private offset = centered;
  private firedAt = -Infinity;
  private burstShots = 0;

  reset(): void {
    this.offset = centered;
    this.firedAt = -Infinity;
    this.burstShots = 0;
  }

  fire(player: PlayerMotion, now: number, scale = 1): { direction: Vector; recoil: AimOffset } {
    const elapsed = now - this.firedAt;
    if (elapsed >= recoilRecoveryMs) this.burstShots = 0;
    const previous = recoverRecoil(this.offset, elapsed);
    const aim = { x: previous.x * scale, y: previous.y * scale };
    const spread = rifleSpread(player);
    if (spread > 0) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * spread;
      aim.x += Math.cos(angle) * radius;
      aim.y += Math.sin(angle) * radius;
    }

    const side = previous.x + horizontalKick[this.burstShots % horizontalKick.length];
    const rise = previous.y + .024 + .006 * Math.min(this.burstShots, 4);
    this.offset = { x: Math.max(-.055, Math.min(.055, side)), y: Math.min(.12, rise) };
    this.firedAt = now;
    this.burstShots += 1;
    return { direction: aimDirection(player, aim), recoil: { x: this.offset.x * scale, y: this.offset.y * scale } };
  }
}

export function advance(point: Vector, direction: Vector, distance: number): Vector {
  return {
    x: point.x + direction.x * distance,
    y: point.y + direction.y * distance,
    z: point.z + direction.z * distance,
  };
}

function entryFraction(start: Vector, end: Vector, box: Box): number | null {
  let enter = 0;
  let exit = 1;
  for (const [axis, dimension] of axes) {
    const origin = start[axis];
    const delta = end[axis] - origin;
    const min = box[axis] - box[dimension] / 2;
    const max = box[axis] + box[dimension] / 2;
    if (Math.abs(delta) < 1e-10) {
      if (origin < min || origin > max) return null;
      continue;
    }

    const low = (min - origin) / delta;
    const high = (max - origin) / delta;
    enter = Math.max(enter, Math.min(low, high));
    exit = Math.min(exit, Math.max(low, high));
    if (exit < enter) return null;
  }
  return enter;
}

export function firstContact(
  start: Vector,
  end: Vector,
  players: Iterable<PlayerView>,
  shooter: string,
  colliders: readonly Box[] = obstacles,
): Hit | null {
  let hit: Hit | null = null;
  for (const box of colliders) {
    const fraction = entryFraction(start, end, box);
    if (fraction !== null && (!hit || fraction < hit.fraction)) {
      hit = { fraction, targetId: null, zone: null };
    }
  }
  if (start.y > 0 && end.y <= 0) {
    const fraction = start.y / (start.y - end.y);
    if (!hit || fraction < hit.fraction) hit = { fraction, targetId: null, zone: null };
  }

  for (const player of players) {
    if (player.id === shooter || player.hp <= 0) continue;
    const cosine = Math.cos(player.yaw);
    const sine = Math.sin(player.yaw);
    const local = (point: Vector): Vector => {
      const x = point.x - player.x;
      const z = point.z - player.z;
      return { x: cosine * x - sine * z, y: point.y, z: sine * x + cosine * z };
    };
    const a = local(start);
    const b = local(end);
    for (const box of playerHitBoxes(crouchAmount(player))) {
      const fraction = entryFraction(a, b, box);
      if (fraction !== null && (!hit || fraction < hit.fraction - 1e-7)) {
        hit = { fraction, targetId: player.id, zone: box.zone };
      }
    }
  }
  return hit;
}

export function knifeContact(
  shot: Extract<ShotEvent, { weapon: 'knife' }>,
  players: readonly PlayerView[],
  trace: (start: Vector, end: Vector) => Hit | null = (start, end) => firstContact(start, end, players, shot.playerId),
): KnifeHit | null {
  const { origin, direction, range } = shot;
  let hit = trace(origin, advance(origin, direction, range));
  let hitDirection = direction;

  if (!hit?.targetId) {
    let nearest = Infinity;
    const aimSlope = direction.y / Math.hypot(direction.x, direction.z);

    for (const player of players) {
      if (player.id === shot.playerId || player.hp <= 0) continue;
      const x = player.x - origin.x;
      const z = player.z - origin.z;
      // Keep the contact near the aimed height within the torso and head hitboxes.
      const aimHeight = origin.y + aimSlope * Math.hypot(x, z);
      const drop = CROUCH_DROP * crouchAmount(player);
      const y = Math.max(1.3 - drop, Math.min(1.65 - drop, aimHeight)) - origin.y;
      const distance = Math.hypot(x, y, z);
      if (distance === 0 || x * direction.x + y * direction.y + z * direction.z < distance * knifeAimCosine) continue;

      const towardPlayer = { x: x / distance, y: y / distance, z: z / distance };
      const contact = trace(origin, advance(origin, towardPlayer, range));
      if (contact?.targetId !== player.id || contact.fraction >= nearest) continue;
      nearest = contact.fraction;
      hit = contact;
      hitDirection = towardPlayer;
    }
  }

  if (!hit) return null;
  const point = advance(origin, hitDirection, range * hit.fraction);
  const target = players.find(({ id }) => id === hit.targetId);
  if (!target) return { ...hit, point, damage: 0 };

  const x = origin.x - target.x;
  const z = origin.z - target.z;
  const rearProjection = Math.sin(target.yaw) * x + Math.cos(target.yaw) * z;
  const backstab = rearProjection > Math.hypot(x, z) * knifeRearCosine;
  return { ...hit, point, damage: backstab ? 100 : 50 };
}
