export const TICK_RATE = 30;
export const TICK_SECONDS = 1 / TICK_RATE;
export const EYE_HEIGHT = 1.58;
export const CROUCH_DROP = .50;
export const TARGET_SCORES = [5, 7, 9, 11] as const;

export type TargetScore = typeof TARGET_SCORES[number];
export type Weapon = 'rifle' | 'knife';
export type Phase = 'waiting' | 'countdown' | 'playing' | 'roundEnd' | 'result' | 'paused';
export type HitZone = 'head' | 'chest' | 'abdomen' | 'limbs';
export type Vector = { x: number; y: number; z: number };
export type AimOffset = { x: number; y: number };
export type PlayerMotion = {
  x: number; z: number; vx: number; vz: number; yaw: number; pitch: number;
  crouching: boolean;
  crouchAmount?: number;
  crouchVelocity?: number;
};

export type PlayerInput = {
  seq: number;
  roundId: number;
  moveX: number;
  moveZ: number;
  yaw: number;
  pitch: number;
  crouching?: boolean;
  fire: boolean;
  reload: boolean;
  weapon: Weapon;
};

export type PlayerView = PlayerMotion & {
  id: string;
  slot: 0 | 1;
  hp: number;
  score: number;
  ammo: number;
  reserve: number;
  weapon: Weapon;
  ready: boolean;
  connected: boolean;
  ack: number;
  reloading: boolean;
  reloadRemainingMs?: number;
};

export type ProjectileProgress = { projectileId: number; traveled: number };

export type Snapshot = {
  type: 'snapshot';
  phase: Phase;
  roundId: number;
  tick?: number;
  round: number;
  remainingMs: number;
  hostId: string | null;
  targetScore: number;
  winner: string | null;
  roundWinner: string | null;
  players: PlayerView[];
  projectiles?: ProjectileProgress[];
};

export type ShotEvent = {
  type: 'shot';
  roundId: number;
  playerId: string;
  projectileId: number;
  origin: Vector;
  direction: Vector;
  speed: number;
  range: number;
  traveled?: number;
} & ({ weapon: 'rifle'; recoil: AimOffset } | { weapon: 'knife' });

export type ImpactEvent = {
  type: 'impact';
  roundId: number;
  projectileId: number;
  playerId: string;
  targetId: string | null;
  point: Vector;
  zone: HitZone | null;
};

export type ClientMessage =
  | { type: 'create' }
  | { type: 'join'; code: string }
  | { type: 'reconnect'; code: string; token: string }
  | { type: 'setTargetScore'; targetScore: TargetScore }
  | { type: 'ready'; ready: boolean; targetScore?: number }
  | { type: 'leave' }
  | { type: 'input'; input: PlayerInput };

export type ServerMessage =
  | { type: 'joined'; code: string; playerId: string; token: string }
  | { type: 'error'; message: string }
  | Snapshot
  | ShotEvent
  | ImpactEvent;
