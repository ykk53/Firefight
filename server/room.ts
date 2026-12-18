import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { spawns } from '../shared/arena';
import {
  TICK_SECONDS,
  type ImpactEvent,
  type Phase,
  type PlayerInput,
  type PlayerView,
  type ServerMessage,
  type ShotEvent,
  type Snapshot,
  type Vector,
} from '../shared/protocol';
import {
  BULLET_RANGE,
  BULLET_SPEED,
  KNIFE_INTERVAL_MS,
  KNIFE_RANGE,
  RIFLE_MAGAZINE,
  RIFLE_RELOAD_MS,
  RIFLE_RESERVE,
  RIFLE_SHOT_INTERVAL_MS,
  stepMovement,
} from '../shared/simulation';
import { advance, aimDirection, eyePosition, firstContact, RifleRecoil, zoneDamage } from '../shared/combat';

const RECONNECT_MS = 20_000;
const INTERMISSION_MS = 1600;
const INPUT_MAX_AGE_MS = 300;
const MAX_INPUT_QUEUE = 8;

type RoomOptions = { countdownMs: number; roundMs: number; targetScore: number };
type Projectile = { shot: ShotEvent; point: Vector; remaining: number };

export type Participant = {
  view: PlayerView;
  token: string;
  socket: WebSocket | null;
  disconnectUntil: number;
  inputs: PlayerInput[];
  input: PlayerInput | null;
  inputAt: number;
  latestSequence: number;
  nextAttackAt: number;
  reloadUntil: number;
  rifleRecoil: RifleRecoil;
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clearInput(player: Participant): void {
  player.inputs.length = 0;
  player.input = null;
  player.inputAt = 0;
  player.view.ack = player.latestSequence;
  player.view.vx = 0;
  player.view.vz = 0;
}

export function send(socket: WebSocket, event: ServerMessage): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 512 * 1024) {
    socket.terminate();
    return;
  }
  if (event.type === 'snapshot' && socket.bufferedAmount > 64 * 1024) return;
  socket.send(JSON.stringify(event));
}

export class Room {
  readonly participants = new Map<string, Participant>();
  private phase: Phase = 'waiting';
  private round = 0;
  private roundId = 0;
  private phaseUntil = 0;
  private winner: string | null = null;
  private roundWinner: string | null = null;
  private projectiles: Projectile[] = [];
  private projectileId = 0;

  constructor(readonly code: string, private readonly options: RoomOptions) {}

  add(socket: WebSocket): Participant | null {
    if (this.participants.size >= 2 || (this.phase !== 'waiting' && this.phase !== 'result')) return null;
    if (this.phase === 'result') this.prepareLobby();
    const slot = [...this.participants.values()].some((player) => player.view.slot === 0) ? 1 : 0;
    const view: PlayerView = {
      ...spawns[slot],
      id: randomBytes(8).toString('hex'),
      slot,
      connected: true,
      ready: false,
      hp: 100,
      score: 0,
      ammo: RIFLE_MAGAZINE,
      reserve: RIFLE_RESERVE,
      weapon: 'rifle',
      vx: 0,
      vz: 0,
      pitch: 0,
      ack: 0,
      reloading: false,
    };
    const player: Participant = {
      view, token: randomBytes(24).toString('base64url'), socket, disconnectUntil: 0,
      inputs: [], input: null, inputAt: 0, latestSequence: 0, nextAttackAt: 0, reloadUntil: 0,
      rifleRecoil: new RifleRecoil(),
    };
    this.participants.set(view.id, player);
    return player;
  }

  restore(socket: WebSocket, token: string, now: number): Participant | null {
    for (const player of this.participants.values()) {
      if (player.token !== token || player.socket || player.disconnectUntil <= now) continue;
      player.socket = socket;
      player.disconnectUntil = 0;
      player.view.connected = true;
      player.latestSequence = 0;
      clearInput(player);
      if (this.phase === 'paused' && this.allConnected()) this.beginRound(now);
      return player;
    }
    return null;
  }

  setReady(player: Participant, ready: boolean, now: number): void {
    if (this.phase !== 'waiting' && this.phase !== 'result') return;
    player.view.ready = ready;
    if (this.allConnected() && [...this.participants.values()].every((entry) => entry.view.ready)) {
      this.prepareLobby();
      this.beginRound(now);
    }
    this.publish(now);
  }

  detach(player: Participant, now: number, voluntary: boolean): void {
    player.view.connected = false;
    player.view.ready = false;
    player.socket = null;
    player.disconnectUntil = now + RECONNECT_MS;
    clearInput(player);

    if (this.phase === 'countdown' || this.phase === 'playing' || this.phase === 'roundEnd') {
      if (this.phase !== 'roundEnd') this.round = Math.max(0, this.round - 1);
      this.phase = 'paused';
      this.projectiles = [];
      this.roundWinner = null;
    }
    if (voluntary) this.remove(player);
    this.publish(now);
  }

  receiveInput(player: Participant, raw: unknown, now: number): void {
    if (this.phase !== 'playing' || !raw || typeof raw !== 'object') return;
    const input = raw as Partial<PlayerInput>;
    if (input.roundId !== this.roundId || !finite(input.seq) || !Number.isSafeInteger(input.seq) ||
        input.seq <= player.latestSequence || !finite(input.moveX) || !finite(input.moveZ) ||
        !finite(input.yaw) || !finite(input.pitch) ||
        (input.weapon !== 'rifle' && input.weapon !== 'knife')) return;

    player.latestSequence = input.seq;
    player.inputAt = now;
    if (player.inputs.length >= MAX_INPUT_QUEUE) player.inputs.shift();
    player.inputs.push({
      seq: input.seq, roundId: this.roundId, yaw: input.yaw % (2 * Math.PI),
      pitch: clamp(input.pitch, -1.48, 1.48),
      moveX: clamp(input.moveX, -1, 1), moveZ: clamp(input.moveZ, -1, 1),
      fire: input.fire === true, reload: input.reload === true, weapon: input.weapon,
    });
  }

  step(now: number): void {
    for (const player of this.participants.values()) {
      if (!player.socket && now >= player.disconnectUntil) this.remove(player);
    }

    if (this.phase === 'countdown' && now >= this.phaseUntil) {
      this.phase = 'playing';
      this.phaseUntil = now + this.options.roundMs;
    } else if (this.phase === 'roundEnd' && now >= this.phaseUntil) {
      this.beginRound(now);
    }
    if (this.phase !== 'playing') return;

    const players = [...this.participants.values()];
    const views = players.map((player) => player.view);
    const damage = new Map<string, number>();
    for (const player of players) this.move(player, now);
    for (const player of players) this.weapons(player, now, views, damage);
    this.fly(views, damage);
    for (const view of views) view.hp = Math.max(0, view.hp - (damage.get(view.id) ?? 0));

    const [a, b] = views;
    if (!a || !b) return;
    if (a.hp <= 0 || b.hp <= 0 || now >= this.phaseUntil) {
      this.finishRound(a.hp === b.hp ? null : a.hp > b.hp ? a : b, now);
    }
  }

  publish(now: number): void {
    const timeout = this.phase === 'paused'
      ? Math.min(...[...this.participants.values()].filter((player) => !player.socket).map((player) => player.disconnectUntil))
      : this.phaseUntil;
    const snapshot: Snapshot = {
      type: 'snapshot', phase: this.phase, round: this.round, roundId: this.roundId,
      remainingMs: timeout > 0 && Number.isFinite(timeout) ? Math.max(0, Math.ceil(timeout - now)) : 0,
      targetScore: this.options.targetScore, winner: this.winner, roundWinner: this.roundWinner,
      players: [...this.participants.values()].map(({ view, reloadUntil }) =>
        view.reloading ? { ...view, reloadRemainingMs: Math.max(0, reloadUntil - now) } : view),
    };
    this.broadcast(snapshot);
  }

  private broadcast(event: ServerMessage): void {
    for (const { socket } of this.participants.values()) {
      if (socket) send(socket, event);
    }
  }

  private allConnected(): boolean {
    return this.participants.size === 2 && [...this.participants.values()].every((entry) => entry.socket);
  }

  private prepareLobby(): void {
    this.phase = 'waiting';
    this.phaseUntil = 0;
    this.round = 0;
    this.winner = null;
    this.roundWinner = null;
    for (const player of this.participants.values()) {
      this.resetPlayer(player);
      player.view.score = 0;
    }
  }

  private remove(player: Participant): void {
    this.participants.delete(player.view.id);
    if (this.phase === 'paused') {
      const survivor = [...this.participants.values()][0];
      this.phase = survivor?.socket ? 'result' : 'waiting';
      this.phaseUntil = 0;
      this.winner = survivor?.socket ? survivor.view.id : null;
      this.roundWinner = null;
      if (this.phase === 'waiting') this.prepareLobby();
    }
  }

  private resetPlayer(player: Participant): void {
    clearInput(player);
    Object.assign(player.view, spawns[player.view.slot], {
      pitch: 0, hp: 100, ammo: RIFLE_MAGAZINE, reserve: RIFLE_RESERVE,
      weapon: 'rifle', ready: false, reloading: false,
    });
    player.nextAttackAt = 0;
    player.reloadUntil = 0;
    player.rifleRecoil.reset();
  }

  private beginRound(now: number): void {
    this.round += 1;
    this.roundId += 1;
    this.roundWinner = null;
    this.projectiles = [];
    this.phase = 'countdown';
    this.phaseUntil = now + this.options.countdownMs;
    for (const player of this.participants.values()) this.resetPlayer(player);
  }

  private finishRound(winner: PlayerView | null, now: number): void {
    this.projectiles = [];
    for (const player of this.participants.values()) clearInput(player);
    this.roundWinner = winner?.id ?? null;
    if (winner && ++winner.score >= this.options.targetScore) {
      this.winner = winner.id;
      this.phase = 'result';
      this.phaseUntil = 0;
      return;
    }
    this.phase = 'roundEnd';
    this.phaseUntil = now + INTERMISSION_MS;
  }

  private move(player: Participant, now: number): void {
    const { view } = player;
    const input = player.inputs.shift();
    if (input) {
      player.input = input;
      view.ack = input.seq;
    }

    const current = player.input && now - player.inputAt <= INPUT_MAX_AGE_MS ? player.input : null;
    if (!current) {
      if (player.input) clearInput(player);
      return;
    }
    if (view.weapon !== current.weapon) {
      view.weapon = current.weapon;
      player.reloadUntil = 0;
      view.reloading = false;
    }
    Object.assign(view, stepMovement(view, current, view.weapon, TICK_SECONDS));
  }

  private weapons(
    player: Participant, now: number, views: PlayerView[], damage: Map<string, number>,
  ): void {
    const { view, input } = player;
    if (player.reloadUntil && now >= player.reloadUntil) {
      const count = Math.min(RIFLE_MAGAZINE - view.ammo, view.reserve);
      view.ammo += count;
      view.reserve -= count;
      view.reloading = false;
      player.reloadUntil = 0;
    }
    if (!input) return;
    if (view.weapon === 'rifle' && input.reload && !view.reloading && view.ammo < RIFLE_MAGAZINE &&
        view.reserve > 0) {
      player.reloadUntil = now + RIFLE_RELOAD_MS;
      view.reloading = true;
    }
    if (!input.fire || view.reloading || now < player.nextAttackAt) return;
    if (view.weapon === 'rifle' && view.ammo === 0) return;

    const aim = view.weapon === 'rifle'
      ? { weapon: view.weapon, ...player.rifleRecoil.fire(view, now) }
      : { weapon: view.weapon, direction: aimDirection(view) };
    const shot: ShotEvent = {
      type: 'shot', roundId: this.roundId, projectileId: ++this.projectileId,
      ...aim, playerId: view.id, origin: eyePosition(view),
      speed: aim.weapon === 'rifle' ? BULLET_SPEED : 0,
      range: aim.weapon === 'rifle' ? BULLET_RANGE : KNIFE_RANGE,
    };
    this.broadcast(shot);
    if (shot.weapon === 'rifle') {
      view.ammo -= 1;
      player.nextAttackAt = now + RIFLE_SHOT_INTERVAL_MS;
      this.projectiles.push({ shot, point: shot.origin, remaining: shot.range });
    } else {
      player.nextAttackAt = now + KNIFE_INTERVAL_MS;
      this.hitAlong(shot, shot.origin, shot.range, views, damage);
    }
  }

  private fly(views: PlayerView[], damage: Map<string, number>): void {
    this.projectiles = this.projectiles.filter((projectile) => {
      const distance = Math.min(projectile.remaining, projectile.shot.speed * TICK_SECONDS);
      if (this.hitAlong(projectile.shot, projectile.point, distance, views, damage)) return false;
      projectile.point = advance(projectile.point, projectile.shot.direction, distance);
      projectile.remaining -= distance;
      return projectile.remaining > 0;
    });
  }

  private hitAlong(
    shot: ShotEvent, start: Vector, distance: number, views: PlayerView[], damage: Map<string, number>,
  ): boolean {
    const end = advance(start, shot.direction, distance);
    const hit = firstContact(start, end, views, shot.playerId);
    if (!hit) return false;

    if (hit.targetId && hit.zone) {
      const points = shot.weapon === 'knife' ? 50 : zoneDamage[hit.zone];
      damage.set(hit.targetId, (damage.get(hit.targetId) ?? 0) + points);
    }
    const impact: ImpactEvent = {
      type: 'impact', playerId: shot.playerId, roundId: shot.roundId, projectileId: shot.projectileId,
      targetId: hit.targetId, point: advance(start, shot.direction, distance * hit.fraction),
      zone: shot.weapon === 'rifle' ? hit.zone : null,
    };
    this.broadcast(impact);
    return true;
  }
}
