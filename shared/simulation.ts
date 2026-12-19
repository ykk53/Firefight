import { obstacles, type Box } from './arena';
import type { PlayerInput, PlayerMotion, PlayerView, Weapon } from './protocol';

export const PLAYER_RADIUS = 0.33;
export const RIFLE_MAGAZINE = 24;
export const RIFLE_RESERVE = 72;
export const RIFLE_SHOT_INTERVAL_MS = 160;
export const RIFLE_RELOAD_MS = 1400;
export const BULLET_SPEED = 112;
export const BULLET_RANGE = 58;
export const KNIFE_RANGE = 1.95;
export const KNIFE_INTERVAL_MS = 540;

export type WeaponTimers = { attackAt: number; reloadAt: number };

export function stepWeapons(
  player: Pick<PlayerView, 'weapon' | 'ammo' | 'reserve' | 'reloading'>,
  timers: WeaponTimers, input: PlayerInput | null, now: number,
): Weapon | null {
  if (input && player.weapon !== input.weapon) {
    player.weapon = input.weapon;
    timers.reloadAt = 0;
    player.reloading = false;
  }
  // Account for rounding when the reload completes on a fixed tick.
  const deadline = now + 1e-7;
  if (player.reloading && deadline >= timers.reloadAt) {
    const count = Math.min(RIFLE_MAGAZINE - player.ammo, player.reserve);
    player.ammo += count;
    player.reserve -= count;
    player.reloading = false;
    timers.reloadAt = 0;
  }
  const rifle = player.weapon === 'rifle';
  if (input?.reload && rifle && !player.reloading && player.ammo < RIFLE_MAGAZINE && player.reserve > 0) {
    timers.reloadAt = now + RIFLE_RELOAD_MS;
    player.reloading = true;
  }
  if (!input?.fire || player.reloading || deadline < timers.attackAt || (rifle && player.ammo === 0)) return null;

  timers.attackAt = now + (rifle ? RIFLE_SHOT_INTERVAL_MS : KNIFE_INTERVAL_MS);
  if (rifle) player.ammo -= 1;
  return player.weapon;
}

export const MOVE_SPEED = 3.85;
const ACCELERATION = 20;
const DECELERATION = 24;
const COUNTER_BRAKE = 135;
const CROUCH_RESPONSE = 26;

export function crouchAmount(player: PlayerMotion): number {
  return player.crouchAmount ?? Number(player.crouching === true);
}

export function stepCrouch(player: PlayerMotion, crouching: boolean, dt: number) {
  const target = Number(crouching);
  const offset = crouchAmount(player) - target;
  const velocity = player.crouchVelocity ?? 0;
  if (Math.abs(offset) < .0001 && Math.abs(velocity) < .003) {
    return { crouching, crouchAmount: target, crouchVelocity: 0 };
  }

  // A critically damped spring carries its velocity through a change of direction.
  const rate = CROUCH_RESPONSE;
  const travel = (velocity + rate * offset) * dt;
  const decay = Math.exp(-rate * dt);
  return {
    crouching,
    crouchAmount: clamp(target + (offset + travel) * decay, 0, 1),
    crouchVelocity: (velocity - rate * travel) * decay,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function blocksMovement(x: number, z: number, colliders: readonly Box[] = obstacles): boolean {
  for (const box of colliders) {
    if (box.y + box.height / 2 <= 0 || box.y - box.height / 2 >= 1.76) continue;
    const closestX = clamp(x, box.x - box.width / 2, box.x + box.width / 2);
    const closestZ = clamp(z, box.z - box.depth / 2, box.z + box.depth / 2);
    if ((x - closestX) ** 2 + (z - closestZ) ** 2 < PLAYER_RADIUS ** 2) return true;
  }
  return false;
}

export function stepMovement(
  position: PlayerMotion, input: PlayerInput, weapon: Weapon, dt: number, colliders: readonly Box[] = obstacles,
): PlayerMotion {
  // Positive moveZ is forward. A yaw of zero faces -Z.
  const scale = Math.max(1, Math.hypot(input.moveX, input.moveZ));
  const crouching = input.crouching === true;
  const baseSpeed = MOVE_SPEED * (crouching ? .48 : 1);
  const speed = baseSpeed * (weapon === 'knife' ? 1.25 : 1) / scale;
  const sin = Math.sin(input.yaw);
  const cos = Math.cos(input.yaw);
  const desiredX = (input.moveX * cos - input.moveZ * sin) * speed;
  const desiredZ = (-input.moveX * sin - input.moveZ * cos) * speed;
  // A deliberate reversal brakes to rest first. Allow a little aim rotation during the tap.
  const currentSpeed = Math.hypot(position.vx, position.vz);
  const desiredSpeed = Math.hypot(desiredX, desiredZ);
  const braking = desiredSpeed >= baseSpeed * .5 &&
    position.vx * desiredX + position.vz * desiredZ < -.9 * currentSpeed * desiredSpeed;
  const deltaX = (braking ? 0 : desiredX) - position.vx;
  const deltaZ = (braking ? 0 : desiredZ) - position.vz;
  const change = Math.hypot(deltaX, deltaZ);
  const brakingRate = COUNTER_BRAKE * Math.max(1, currentSpeed / MOVE_SPEED);
  const maximumChange = (braking ? brakingRate : desiredSpeed ? ACCELERATION : DECELERATION) * dt;
  const weight = change > maximumChange ? maximumChange / change : 1;

  let vx = position.vx + deltaX * weight;
  let vz = position.vz + deltaZ * weight;
  let x = position.x + vx * dt;
  let z = position.z + vz * dt;

  if (blocksMovement(x, position.z, colliders)) {
    x = position.x;
    vx = 0;
  }
  if (blocksMovement(x, z, colliders)) {
    z = position.z;
    vz = 0;
  }

  return { x, z, vx, vz, yaw: input.yaw, pitch: input.pitch, ...stepCrouch(position, crouching, dt) };
}
