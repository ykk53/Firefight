import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalMovement, OpponentMovement } from '../client/online-movement';
import { TICK_SECONDS, type PlayerInput, type PlayerView } from '../shared/protocol';
import { blocksMovement, MOVE_SPEED } from '../shared/simulation';

const tickMs = TICK_SECONDS * 1000;
const stride = MOVE_SPEED * TICK_SECONDS;

function player(x = 0, ack = 0): PlayerView {
  return {
    id: 'a', slot: 0, x, z: 23, vx: MOVE_SPEED, vz: 0, yaw: 0, pitch: 0, crouching: false,
    ack, hp: 100, score: 0, ammo: 24, reserve: 72, weapon: 'rifle', ready: true,
    connected: true, reloading: false,
  };
}

function move(seq: number, moveX = 1): PlayerInput {
  return { seq, moveX, moveZ: 0, yaw: 0, pitch: 0, roundId: 1, weapon: 'rifle', fire: false, reload: false };
}

test('batched and repeated acknowledgements do not move either end of a rendered step', () => {
  const local = new LocalMovement(player());
  local.step(move(1));
  local.step(move(2));
  // Two inputs arrived together and only consumed one tick on the server.
  local.reconcile(player(stride, 2));
  assert.equal(local.previous.x, stride);
  assert.equal(local.current.x, 2 * stride);
  local.step(move(3));
  assert.ok(local.current.x > 2.8 * stride && local.current.x < 3 * stride);
  const before = local.current.x;
  // Server kept walking without a new input. Replay the still unacknowledged step.
  local.reconcile(player(2 * stride, 2));
  assert.equal(local.current.x, before);
  local.step(move(4));
  assert.ok(local.current.x > before + stride && local.current.x < 4 * stride);
});

test('counter-strafing brakes immediately and a stopped camera converges to the server', () => {
  const local = new LocalMovement(player());
  local.step(move(1, -1));
  assert.equal(local.current.vx, 0);
  local.step(move(2, -1));
  assert.ok(local.current.vx < 0 && local.current.x < 0);
  local.reconcile({ ...player(-.12, 2), vx: 0 });
  for (let seq = 3; seq <= 20; seq++) {
    local.step(move(seq, 0));
    assert.ok(local.current.x <= local.previous.x && local.current.x >= -.12);
  }
  assert.equal(local.current.x, -.12);
});

test('corrections respect walls and a large displacement resets both render positions', () => {
  const local = new LocalMovement(player(19.3));
  local.reconcile(player(19.18));
  local.step(move(1));
  assert.ok(!blocksMovement(local.current.x, local.current.z));
  local.step(move(2));
  assert.equal(local.current.vx, 0);
  local.reconcile(player(0, 2));
  assert.equal(local.previous.x, 0);
  assert.equal(local.current.x, 0);
});

test('a late stop correction cannot move the camera faster than walking', () => {
  const local = new LocalMovement({ ...player(), vx: 0 });
  local.reconcile({ ...player(.7), vx: 0 });
  for (let seq = 1; seq <= 20; seq++) {
    local.step(move(seq, 0));
    assert.ok(local.current.x - local.previous.x <= stride + 1e-8);
  }
  assert.equal(local.current.x, .7);
});

test('a predicted stop waits for release acknowledgement but not the last braking tick', () => {
  const local = new LocalMovement(player());
  for (let seq = 1; seq <= 5; seq++) local.step(move(seq, 0));
  const stopped = local.current.x;
  assert.equal(local.current.vx, 0);
  local.reconcile(player(-.1));
  local.step(move(6, 0));
  assert.ok(Math.abs(local.current.x - stopped) < 1e-8);
  // The server has processed the release and has one braking tick left.
  local.reconcile({ ...player(stopped + .1, 5), vx: .5 });
  for (let seq = 7; seq <= 22; seq++) local.step(move(seq, 0));
  assert.equal(local.current.x, stopped + .1);
});

test('opponent moves continuously across uneven and batched snapshots without extrapolating', () => {
  const remote = new OpponentMovement();
  const arrivals = [0, 60, 130, 130, 205, 265, 300, 370, 400, 485, 505];
  let next = 0;
  let lastX = 0;
  for (let now = 0; now <= 550; now += 10) {
    while (arrivals[next] <= now) {
      const tick = Math.ceil(next++ * 1.5);
      remote.record(player(tick * stride), tick * tickMs, now);
    }
    const x = remote.sample(now)!.x;
    if (now >= 100) assert.ok(x > lastX && x - lastX < MOVE_SPEED * .012);
    lastX = x;
  }
  assert.equal(remote.sample(800)!.x, 15 * stride);
  remote.record(player(9), 900, 900);
  assert.equal(remote.sample(900)!.x, 9);
});

test('a burst after a stalled render cannot leave the playback clock behind its history', () => {
  const remote = new OpponentMovement();
  for (let tick = 0; tick <= 30; tick++) remote.record(player(tick * stride), tick * tickMs, 1000);
  const first = remote.sample(1000)!.x;
  assert.ok(first >= 25 * stride && first < 30 * stride);
  assert.ok(remote.sample(1016)!.x > first);
});

test('opponent interpolates turns and stance, rejects old snapshots and resets on replacement', () => {
  const remote = new OpponentMovement();
  remote.record({ ...player(), yaw: Math.PI - .1 }, 0, 0);
  remote.record({ ...player(2 * stride), yaw: -Math.PI + .1, crouching: true, crouchAmount: .6 }, 2 * tickMs, 2 * tickMs);
  remote.record(player(99), tickMs, 80);
  const mid = remote.sample(3 * tickMs)!;
  assert.ok(Math.abs(mid.yaw - Math.PI) < .001);
  assert.ok(Math.abs(mid.x - stride) < .001);
  assert.ok(Math.abs(mid.crouchAmount! - .3) < .001);
  remote.record({ ...player(-5), id: 'b' }, 0, 150);
  assert.equal(remote.sample(150)!.x, -5);
});
