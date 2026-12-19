import { advance, aimDirection, eyePosition, firstContact, knifeContact, RifleRecoil } from '../shared/combat';
import { TICK_RATE, TICK_SECONDS, type HitZone, type ImpactEvent, type PlayerInput, type PlayerView, type ShotEvent, type Vector } from '../shared/protocol';
import { rangeBoards, rangeDummies, rangeSpawn, rangeWalls, sanitizeRangeTuning, type RangeStats, type RangeTuning } from '../shared/range';
import { KNIFE_INTERVAL_MS, KNIFE_RANGE, RIFLE_RESERVE, stepMovement } from '../shared/simulation';

type PracticeEvent = ShotEvent | ImpactEvent;
type Projectile = { shot: ShotEvent; point: Vector; remaining: number; tuning: RangeTuning };

const RESPAWN_MS = 900;
const damageKey = {
  head: 'damageHead',
  chest: 'damageChest',
  abdomen: 'damageAbdomen',
  limbs: 'damageLimbs',
} as const satisfies Record<HitZone, keyof RangeTuning>;

function createActor(id: string, spawn: { x: number; z: number; yaw: number }, slot: 0 | 1): PlayerView {
  return {
    ...spawn, id, slot, vx: 0, vz: 0, pitch: 0, crouching: false, crouchAmount: 0, crouchVelocity: 0, hp: 100, score: 0,
    ammo: 0, reserve: RIFLE_RESERVE, weapon: 'rifle', ready: true, connected: true, ack: 0, reloading: false,
  };
}

function findPracticeContact(start: Vector, end: Vector, actors: PlayerView[], shooter: string) {
  let nearest = firstContact(start, end, actors, shooter, rangeWalls);
  const deltaZ = end.z - start.z;
  if (Math.abs(deltaZ) < 1e-8) return nearest;

  for (const board of rangeBoards) {
    const fraction = (board.z - start.z) / deltaZ;
    if (fraction < 0 || fraction > 1 || (nearest && fraction >= nearest.fraction - 1e-7)) continue;
    const x = start.x + (end.x - start.x) * fraction;
    const y = start.y + (end.y - start.y) * fraction;
    if ((x - board.x) ** 2 + (y - board.y) ** 2 <= board.radius ** 2) {
      nearest = { fraction, targetId: board.id, zone: null };
    }
  }
  return nearest;
}

export class PracticeSession {
  readonly player = createActor('range-player', rangeSpawn, 0);
  readonly actors = rangeDummies.map(({ id, x, z }) => createActor(id, { x, z, yaw: Math.PI }, 1));
  readonly stats: RangeStats = { shots: 0, hits: 0, downs: 0, lastTarget: null, lastZone: null, lastDamage: null };
  private tuning: RangeTuning;
  private tick = 0;
  private shotSequence = 0;
  private nextAttackAt = 0;
  private reloadAt = 0;
  private readonly rifleRecoil = new RifleRecoil();
  private projectiles: Projectile[] = [];
  private readonly respawns = new Map<PlayerView, number>();

  constructor(tuning: RangeTuning) {
    this.tuning = sanitizeRangeTuning(tuning);
    this.reset();
  }

  setTuning(tuning: RangeTuning): void {
    const next = sanitizeRangeTuning(tuning);
    if (next.magazine !== this.tuning.magazine) {
      this.player.ammo = next.magazine;
      this.cancelReload();
    }
    if (next.reloadMs !== this.tuning.reloadMs) this.cancelReload();
    if (next.shotIntervalMs !== this.tuning.shotIntervalMs) this.nextAttackAt = 0;
    if (next.recoil !== this.tuning.recoil) this.rifleRecoil.reset();
    this.tuning = next;
  }

  reset(): void {
    this.tick = 0;
    this.shotSequence = 0;
    this.nextAttackAt = 0;
    this.projectiles = [];
    this.respawns.clear();
    this.rifleRecoil.reset();
    this.cancelReload();
    Object.assign(this.player, rangeSpawn, {
      vx: 0, vz: 0, pitch: 0, crouching: false, crouchAmount: 0, crouchVelocity: 0,
      weapon: 'rifle', ammo: this.tuning.magazine, ack: 0,
    });
    for (const actor of this.actors) actor.hp = 100;
    Object.assign(this.stats, { shots: 0, hits: 0, downs: 0, lastTarget: null, lastZone: null, lastDamage: null });
  }

  get timeMs(): number {
    return this.tick * 1000 / TICK_RATE;
  }

  reloadProgress(now: number): number | null {
    if (!this.reloadAt) return null;
    return Math.max(0, Math.min(1, 1 - (this.reloadAt - now) / this.tuning.reloadMs));
  }

  step(input: PlayerInput): PracticeEvent[] {
    this.tick += 1;
    const now = this.timeMs;
    const events: PracticeEvent[] = [];
    for (const [actor, at] of this.respawns) {
      if (now < at) continue;
      actor.hp = 100;
      this.respawns.delete(actor);
    }

    if (this.player.weapon !== input.weapon) {
      this.player.weapon = input.weapon;
      this.cancelReload();
    }
    Object.assign(this.player, stepMovement(this.player, input, input.weapon, TICK_SECONDS, rangeWalls));
    if (this.reloadAt && now >= this.reloadAt) {
      this.player.ammo = this.tuning.magazine;
      this.cancelReload();
    }

    if (input.weapon === 'rifle' && input.reload && !this.reloadAt && this.player.ammo < this.tuning.magazine) {
      this.reloadAt = now + this.tuning.reloadMs;
      this.player.reloading = true;
    }
    if (input.fire && !this.reloadAt && now >= this.nextAttackAt) this.attack(now, events);

    this.projectiles = this.projectiles.filter((projectile) => {
      const distance = Math.min(projectile.remaining, projectile.shot.speed * TICK_SECONDS);
      if (this.hit(projectile, distance, now, events)) return false;
      projectile.point = advance(projectile.point, projectile.shot.direction, distance);
      projectile.remaining -= distance;
      return projectile.remaining > 0;
    });
    return events;
  }

  private cancelReload(): void {
    this.reloadAt = 0;
    this.player.reloading = false;
  }

  private attack(now: number, events: PracticeEvent[]): void {
    const { player, tuning } = this;
    if (player.weapon === 'rifle' && player.ammo === 0) return;

    const aim = player.weapon === 'rifle'
      ? { weapon: player.weapon, ...this.rifleRecoil.fire(player, now, tuning.recoil) }
      : { weapon: player.weapon, direction: aimDirection(player) };
    const shot: ShotEvent = {
      type: 'shot', roundId: 0, projectileId: ++this.shotSequence, playerId: player.id,
      ...aim, origin: eyePosition(player),
      speed: aim.weapon === 'rifle' ? tuning.bulletSpeed : 0,
      range: aim.weapon === 'rifle' ? tuning.bulletRange : KNIFE_RANGE,
    };
    const projectile = { shot, point: shot.origin, remaining: shot.range, tuning };
    this.nextAttackAt = now + (shot.weapon === 'rifle' ? tuning.shotIntervalMs : KNIFE_INTERVAL_MS);
    events.push(shot);
    if (shot.weapon === 'rifle') {
      player.ammo -= 1;
      this.stats.shots += 1;
      this.projectiles.push(projectile);
    } else {
      this.hit(projectile, shot.range, now, events);
    }
  }

  private hit(projectile: Projectile, distance: number, now: number, events: PracticeEvent[]): boolean {
    const { point, shot, tuning } = projectile;
    const trace = (start: Vector, end: Vector) => findPracticeContact(start, end, this.actors, shot.playerId);
    const knifeHit = shot.weapon === 'knife' ? knifeContact(shot, this.actors, trace) : null;
    const hit = shot.weapon === 'knife' ? knifeHit : trace(point, advance(point, shot.direction, distance));
    if (!hit) return false;

    const rifle = shot.weapon === 'rifle';
    const zone = rifle ? hit.zone : null;
    const targetId = hit.targetId;
    if (targetId) {
      const target = rangeDummies.find(({ id }) => id === targetId) ?? rangeBoards.find(({ id }) => id === targetId);
      const actor = this.actors.find(({ id }) => id === targetId);
      this.stats.lastTarget = target?.label ?? null;
      this.stats.lastZone = zone;
      this.stats.lastDamage = null;
      if (rifle) this.stats.hits += 1;

      if (actor && hit.zone) {
        const damage = knifeHit?.damage ?? tuning[damageKey[hit.zone]];
        actor.hp = Math.max(0, actor.hp - damage);
        this.stats.lastDamage = damage;
        if (actor.hp === 0) {
          this.stats.downs += 1;
          this.respawns.set(actor, now + RESPAWN_MS);
        }
      }
    }

    events.push({
      type: 'impact', roundId: shot.roundId, playerId: shot.playerId, projectileId: shot.projectileId,
      targetId, point: knifeHit?.point ?? advance(point, shot.direction, distance * hit.fraction), zone,
    });
    return true;
  }
}
