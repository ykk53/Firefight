import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PracticeSession } from '../client/practice';
import { CROUCH_DROP, EYE_HEIGHT, type PlayerInput } from '../shared/protocol';
import { defaultRangeTuning, rangeBoards, rangeDummies, rangeSpawn } from '../shared/range';

const idle: PlayerInput = {
  seq: 0, roundId: 0, moveX: 0, moveZ: 0, yaw: 0, pitch: 0, fire: false, reload: false, weapon: 'rifle',
};

function aim(x: number, y: number, z: number): Pick<PlayerInput, 'yaw' | 'pitch'> {
  const dx = x - rangeSpawn.x;
  const dz = z - rangeSpawn.z;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(y - EYE_HEIGHT, Math.hypot(dx, dz)) };
}

function advance(practice: PracticeSession, ticks: number, input = idle) {
  const events = [];
  for (let tick = 0; tick < ticks; tick++) events.push(...practice.step(input));
  return events;
}

test('crouching slows movement, lowers the shot origin and clears on release or reset', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  const move = { ...idle, moveX: 1 };
  advance(practice, 10, move);
  const standingSpeed = practice.player.vx;
  practice.reset();

  const start = practice.step({ ...idle, crouching: true, fire: true }).find((event) => event.type === 'shot');
  assert.ok(start && start.origin.y < EYE_HEIGHT && start.origin.y > EYE_HEIGHT - CROUCH_DROP);
  advance(practice, 18, { ...move, crouching: true });
  assert.equal(practice.player.crouching, true);
  assert.ok(practice.player.vx > 0 && practice.player.vx < standingSpeed);
  const shot = practice.step({ ...idle, crouching: true, fire: true }).find((event) => event.type === 'shot');
  assert.equal(shot?.origin.y, EYE_HEIGHT - CROUCH_DROP);

  practice.step(idle);
  assert.equal(practice.player.crouching, false);
  assert.ok(practice.player.crouchAmount! > 0 && practice.player.crouchAmount! < 1);
  advance(practice, 18);
  assert.equal(practice.player.crouchAmount, 0);
  practice.step({ ...idle, crouching: true });
  practice.reset();
  assert.equal(practice.player.crouching, false);
  assert.equal(practice.player.crouchAmount, 0);
});

test('reversing a crouch keeps its motion continuous and returns to standing', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  practice.step({ ...idle, crouching: true });
  const beforeRelease = practice.player.crouchAmount!;
  practice.step(idle);
  const afterRelease = practice.player.crouchAmount!;
  assert.ok(beforeRelease > 0 && afterRelease > beforeRelease && afterRelease < .5);
  advance(practice, 3);
  assert.ok(practice.player.crouchAmount! < afterRelease);
  advance(practice, 18);
  assert.equal(practice.player.crouchAmount, 0);
});

test('practice registers flight, circular board hits, adjustable dummy damage, and respawn', () => {
  const tuning = { ...defaultRangeTuning, bulletSpeed: 30, damageHead: 66 };
  const practice = new PracticeSession(tuning);
  const board = rangeBoards[0];
  const shootBoard = { ...idle, ...aim(board.x, board.y, board.z), fire: true };
  assert.deepEqual(practice.step(shootBoard).map(({ type }) => type), ['shot']);
  assert.equal(practice.stats.hits, 0);
  const boardHit = advance(practice, 12).find((event) => event.type === 'impact');
  assert.equal(boardHit?.targetId, board.id);
  assert.equal(practice.stats.lastDamage, null);

  const outsideCircle = { ...idle, ...aim(board.x + 0.44, board.y + 0.42, board.z), fire: true };
  practice.step(outsideCircle);
  assert.equal(advance(practice, 38).find((event) => event.type === 'impact')?.targetId, null);
  assert.equal(practice.stats.hits, 1);

  const dummy = rangeDummies[0];
  const shootDummy = { ...idle, ...aim(dummy.x, 1.65, dummy.z), fire: true };
  practice.step(shootDummy);
  const dummyHit = advance(practice, 12).find((event) => event.type === 'impact');
  assert.equal(dummyHit?.targetId, dummy.id);
  assert.equal(dummyHit?.zone, 'head');
  assert.equal(practice.actors[0].hp, 34);
  assert.equal(practice.stats.lastDamage, 66);
  practice.step(shootDummy);
  advance(practice, 12);
  assert.equal(practice.actors[0].hp, 0);
  assert.equal(practice.stats.downs, 1);
  advance(practice, 29);
  assert.equal(practice.actors[0].hp, 100);

  practice.setTuning({ ...tuning, bulletRange: 3 });
  practice.step(shootBoard);
  assert.equal(advance(practice, 12).some(({ type }) => type === 'impact'), false);
  assert.deepEqual([practice.stats.shots, practice.stats.hits], [5, 3]);
});

test('practice uses its own walls and supports repeatable reload and reset', () => {
  const practice = new PracticeSession({ ...defaultRangeTuning, magazine: 2, reloadMs: 100, shotIntervalMs: 60 });
  advance(practice, 3, { ...idle, fire: true });
  assert.equal(practice.player.ammo, 0);
  assert.deepEqual(practice.step({ ...idle, fire: true }), []);
  practice.step({ ...idle, reload: true });
  assert.equal(practice.player.reloading, true);
  assert.ok((practice.reloadProgress(practice.timeMs) ?? 1) < 1e-9);
  assert.ok(Math.abs(practice.reloadProgress(practice.timeMs + 50)! - .5) < 1e-9);
  advance(practice, 3);
  assert.equal(practice.player.ammo, 2);
  assert.equal(practice.player.reloading, false);
  assert.equal(practice.reloadProgress(practice.timeMs), null);

  advance(practice, 100, { ...idle, moveZ: -1 });
  assert.ok(practice.player.z > rangeSpawn.z && practice.player.z < 7.2);
  practice.reset();
  assert.equal(practice.player.z, rangeSpawn.z);
  assert.equal(practice.player.ammo, 2);
  assert.deepEqual(practice.stats, { shots: 0, hits: 0, downs: 0, lastTarget: null, lastZone: null, lastDamage: null });
});

test('practice switches to the knife during a reload and can hit a dummy', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  const dummy = rangeDummies[0];
  Object.assign(practice.player, { x: dummy.x, z: dummy.z + 1.3 });
  practice.step({ ...idle, yaw: Math.PI, fire: true });
  practice.step({ ...idle, reload: true });
  advance(practice, 5);
  assert.equal(practice.player.reloading, true);

  const events = practice.step({ ...idle, weapon: 'knife', fire: true });
  assert.equal(practice.player.weapon, 'knife');
  assert.equal(practice.reloadProgress(practice.timeMs), null);
  assert.equal(events.find((event) => event.type === 'impact')?.targetId, dummy.id);
  assert.equal(practice.actors[0].hp, 50);
  assert.equal(practice.player.ammo, defaultRangeTuning.magazine - 1);

  practice.step(idle);
  assert.equal(practice.player.weapon, 'rifle');
});

test('practice knife tolerates off-center swings and only kills in one hit from behind', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  const dummy = rangeDummies[0];
  const swing = { ...idle, weapon: 'knife', fire: true } as const;
  const offset = Math.PI / 9;

  Object.assign(practice.player, { x: dummy.x, z: dummy.z + 2 });
  practice.step({ ...swing, yaw: offset });
  assert.equal(practice.actors[0].hp, 50);

  practice.reset();
  Object.assign(practice.player, { x: dummy.x + 1.5, z: dummy.z });
  practice.step({ ...swing, yaw: Math.PI / 2 });
  assert.equal(practice.actors[0].hp, 50);

  practice.reset();
  Object.assign(practice.player, { x: dummy.x, z: dummy.z - 2 });
  const events = practice.step({ ...swing, yaw: Math.PI + offset });
  assert.equal(events.find((event) => event.type === 'impact')?.targetId, dummy.id);
  assert.equal(practice.actors[0].hp, 0);
  assert.equal(practice.stats.lastDamage, 100);
  assert.equal(practice.stats.downs, 1);
});

test('practice knife respects range, swing angle, and walls', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  const dummy = rangeDummies[0];
  const swing = { ...idle, weapon: 'knife', fire: true } as const;

  Object.assign(practice.player, { x: dummy.x, z: dummy.z + 2.5 });
  practice.step({ ...swing, yaw: Math.PI / 9 });
  assert.equal(practice.actors[0].hp, 100);

  practice.reset();
  Object.assign(practice.player, { x: dummy.x, z: dummy.z + 1.4 });
  practice.step({ ...swing, yaw: Math.PI / 5 });
  assert.equal(practice.actors[0].hp, 100);

  practice.reset();
  Object.assign(practice.player, { x: 7.3, z: dummy.z });
  practice.actors[0].x = 8.75;
  const events = practice.step({ ...swing, yaw: -Math.PI / 2 + Math.PI / 9 });
  assert.equal(events.find((event) => event.type === 'impact')?.targetId, null);
  assert.equal(practice.actors[0].hp, 100);
});

test('rifle bursts climb and change direction while spaced shots recover', () => {
  const practice = new PracticeSession(defaultRangeTuning);
  const fire = { ...idle, fire: true };
  const burst = advance(practice, 17, fire).filter((event) => event.type === 'shot');
  assert.equal(burst.length, 4);
  const [first, second, third, fourth] = burst;
  assert.deepEqual(first.direction, { x: 0, y: 0, z: -1 });
  assert.ok(second.direction.y > 0 && third.direction.y > second.direction.y);
  assert.ok(third.direction.x > second.direction.x && fourth.direction.x !== third.direction.x);

  advance(practice, 9);
  const tap = practice.step(fire).find((event) => event.type === 'shot');
  assert.deepEqual(tap?.direction, first.direction);

  practice.reset();
  assert.deepEqual(practice.step(fire).find((event) => event.type === 'shot')?.direction, first.direction);
  practice.setTuning({ ...defaultRangeTuning, recoil: 0 });
  const noRecoil = advance(practice, 17, fire).filter((event) => event.type === 'shot');
  assert.ok(noRecoil.length > 1);
  for (const shot of noRecoil) assert.deepEqual(shot.direction, first.direction);
});

test('standing and crouched movement increase the random spread of the first shot', (t) => {
  const samples = [0, .25, .25, .25, 0, .25, .25, .25];
  const random = t.mock.method(Math, 'random', () => samples.shift()!);
  const practice = new PracticeSession(defaultRangeTuning);
  for (const { crouching, expected } of [
    { crouching: false, expected: .036 * 1.10 },
    { crouching: true, expected: .036 * .48 ** 2 * 1.30 },
  ]) {
    const move = { ...idle, moveX: 1, crouching };
    for (const axis of ['x', 'y'] as const) {
      advance(practice, 18, move);
      const shot = practice.step({ ...move, fire: true }).find((event) => event.type === 'shot');
      assert.ok(shot);
      assert.ok(Math.abs(shot.direction[axis] / -shot.direction.z - expected) < 1e-10);
      assert.ok(Math.abs(shot.direction[axis === 'x' ? 'y' : 'x']) < 1e-10);
      assert.ok(Math.abs(Math.hypot(...Object.values(shot.direction)) - 1) < 1e-10);
      practice.reset();
    }
  }
  advance(practice, 18, { ...idle, crouching: true });
  const stationary = practice.step({ ...idle, crouching: true, fire: true }).find((event) => event.type === 'shot');
  assert.ok(stationary);
  assert.equal(Math.hypot(stationary.direction.x, stationary.direction.y), 0);
  assert.equal(random.mock.callCount(), 8);
});

test('an opposite tap stops a strafe before firing and holding reverses after the stop', () => {
  for (const direction of [-1, 1]) {
    const practice = new PracticeSession(defaultRangeTuning);
    const strafe = { ...idle, moveX: direction, yaw: .7 };
    advance(practice, 8, strafe);
    practice.step({ ...idle, yaw: .7 });
    const { x, z, vx, vz } = practice.player;
    assert.ok(Math.hypot(vx, vz) > 3);

    const brake = { ...idle, moveX: -direction, yaw: .74 };
    const shot = practice.step({ ...brake, fire: true }).find(event => event.type === 'shot');
    assert.ok(shot);
    assert.equal(Math.hypot(practice.player.vx, practice.player.vz), 0);
    assert.deepEqual([practice.player.x, practice.player.z], [x, z]);
    assert.deepEqual(shot.direction, { x: -Math.sin(brake.yaw), y: 0, z: -Math.cos(brake.yaw) });

    practice.step(brake);
    assert.ok(practice.player.vx * direction < 0);
    assert.ok(Math.hypot(practice.player.vx, practice.player.vz) < 1);
  }
});

test('turning perpendicular keeps momentum while reversing cancels it for either weapon', () => {
  for (const weapon of ['rifle', 'knife'] as const) {
    const practice = new PracticeSession(defaultRangeTuning);
    const run = { ...idle, weapon, moveZ: 1 };
    advance(practice, 8, run);
    practice.step({ ...idle, weapon, moveX: 1 });
    assert.ok(practice.player.vx > 0 && practice.player.vz < 0);
    advance(practice, 8, run);
    practice.step({ ...run, moveZ: -1 });
    assert.equal(Math.hypot(practice.player.vx, practice.player.vz), 0);
    practice.step({ ...idle, weapon });
    assert.equal(Math.hypot(practice.player.vx, practice.player.vz), 0);
  }

  const practice = new PracticeSession(defaultRangeTuning);
  advance(practice, 8, { ...idle, weapon: 'knife', moveZ: 1 });
  practice.step({ ...idle, weapon: 'rifle', moveZ: -1 });
  assert.equal(Math.hypot(practice.player.vx, practice.player.vz), 0);
});
