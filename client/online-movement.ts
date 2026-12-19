import { TICK_SECONDS, type PlayerInput, type PlayerMotion, type PlayerView } from '../shared/protocol';
import { blocksMovement, crouchAmount, MOVE_SPEED, stepMovement } from '../shared/simulation';

const tickMs = TICK_SECONDS * 1000;
const snapDistance = 0.8;

export class LocalMovement {
  private predicted: PlayerMotion;
  private releaseSeq?: number;
  private ack = 0;
  private pending: PlayerInput[] = [];
  previous: PlayerMotion;
  current: PlayerMotion;

  constructor(player: PlayerView) {
    this.predicted = this.previous = this.current = player;
  }

  get switchingToKnife(): boolean {
    return this.pending.some(command => command.weapon === 'knife');
  }

  reconcile(player: PlayerView): void {
    this.ack = player.ack;
    this.pending = this.pending.filter(command => command.seq > player.ack);
    this.predicted = this.pending.reduce<PlayerMotion>((position, command) =>
      stepMovement(position, command, command.weapon, TICK_SECONDS), player);

    // Leave both ends of the current render interval intact for small corrections.
    const error = Math.hypot(this.current.x - this.predicted.x, this.current.z - this.predicted.z);
    if (error > snapDistance) this.previous = this.current = this.predicted;
  }

  step(command: PlayerInput): void {
    this.pending.push(command);
    if (this.pending.length > 90) this.pending.shift();
    if (command.moveX || command.moveZ) this.releaseSeq = undefined;
    else if (this.predicted.vx || this.predicted.vz) this.releaseSeq ??= command.seq;
    this.previous = this.current;
    const dx = this.current.x - this.predicted.x;
    const dz = this.current.z - this.predicted.z;
    const next = stepMovement(this.predicted, command, command.weapon, TICK_SECONDS);
    this.predicted = next;
    this.current = next;
    const error = Math.hypot(dx, dz);
    if (error < .0001) return;

    // Apply the full input displacement immediately. Only the reconciliation error
    // decays, once per fixed step, so higher display rates don't change the response.
    const stopped = !next.vx && !next.vz && !command.moveX && !command.moveZ;
    // Before the server receives the release, its estimated stopping point can
    // change sides between packets. Once acknowledged we can finish braking locally.
    const waitingForRelease = this.releaseSeq !== undefined && this.ack < this.releaseSeq;
    let retain = .9;
    if (stopped) retain = waitingForRelease ? 1 : 1 - Math.min(.45, MOVE_SPEED * TICK_SECONDS / error);
    const x = next.x + dx * retain;
    const z = next.z + dz * retain;
    if (!blocksMovement(x, z)) this.current = { ...next, x, z };
  }
}

type Sample = { time: number; player: PlayerView };
const minBufferMs = 2 * tickMs;
const maxBufferMs = 3 * tickMs;
const maxGapMs = 250;

export class OpponentMovement {
  private readonly samples: Sample[] = [];
  private cursor = 0;
  private lastFrame = 0;
  private lastArrival = 0;
  private bufferMs = minBufferMs;
  private rate = 1;

  record(player: PlayerView, time: number, now: number): void {
    const latest = this.samples.at(-1);
    const restart = !latest || latest.player.id !== player.id ||
      time - latest.time > maxGapMs || now - this.lastFrame > maxGapMs;
    if (restart) {
      this.samples.length = 0;
      this.bufferMs = minBufferMs;
    } else {
      if (time <= latest.time) return;
      // Cover recent gaps in delivery, then give back 20 ms per second on a steady link.
      this.bufferMs = Math.min(maxBufferMs, Math.max(minBufferMs,
        now - this.lastArrival, this.bufferMs - (time - latest.time) * .02));
    }
    const ahead = time - (this.cursor + (now - this.lastFrame) * this.rate);
    if (restart || ahead > this.bufferMs + 2 * tickMs) {
      // Skip a backlog delivered in one burst, e.g. after a suspended frame.
      this.cursor = time - this.bufferMs;
      this.lastFrame = now;
      this.rate = 1;
    } else {
      // Adjust the playback clock gradually instead of restarting it on each packet.
      this.rate = 1 + Math.max(-.08, Math.min(.08, (ahead - this.bufferMs) / 600));
    }
    this.lastArrival = now;
    this.samples.push({ player, time });
    if (this.samples.length > 8) this.samples.shift();
  }

  sample(now: number): PlayerView | null {
    const latest = this.samples.at(-1);
    if (!latest) return null;
    const elapsed = Math.max(0, now - this.lastFrame);
    this.lastFrame = Math.max(now, this.lastFrame);
    // Ease into the last confirmed position when a packet is late. Never project
    // the opponent beyond it (they might already have stopped behind cover).
    const advance = elapsed * this.rate;
    const remaining = latest.time - this.cursor;
    const edge = tickMs / 2;
    const linear = Math.max(0, remaining - edge);
    if (advance <= linear) {
      this.cursor += advance;
    } else {
      const tail = Math.min(remaining, edge) * Math.exp(-(advance - linear) / edge);
      this.cursor = latest.time - (tail < .05 ? 0 : tail);
    }
    while (this.samples.length > 1 && this.samples[1].time <= this.cursor) this.samples.shift();

    const [a, b] = this.samples;
    const from = a.player;
    if (!b) return from;
    const to = b.player;
    const fraction = Math.max(0, (this.cursor - a.time) / (b.time - a.time));
    const yawDelta = Math.atan2(Math.sin(to.yaw - from.yaw), Math.cos(to.yaw - from.yaw));
    const fromCrouch = crouchAmount(from);
    return {
      ...latest.player,
      crouchAmount: fromCrouch + (crouchAmount(to) - fromCrouch) * fraction,
      x: from.x + (to.x - from.x) * fraction,
      z: from.z + (to.z - from.z) * fraction,
      vx: from.vx + (to.vx - from.vx) * fraction,
      vz: from.vz + (to.vz - from.vz) * fraction,
      yaw: from.yaw + yawDelta * fraction,
      pitch: from.pitch + (to.pitch - from.pitch) * fraction,
    };
  }
}
