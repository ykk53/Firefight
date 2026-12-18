import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PracticeSession } from '../client/practice';
import { EYE_HEIGHT, type PlayerInput } from '../shared/protocol';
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
  advance(practice, 3);
  assert.equal(practice.player.ammo, 2);
  assert.equal(practice.player.reloading, false);

  advance(practice, 100, { ...idle, moveZ: -1 });
  assert.ok(practice.player.z > rangeSpawn.z && practice.player.z < 7.2);
  practice.reset();
  assert.equal(practice.player.z, rangeSpawn.z);
  assert.equal(practice.player.ammo, 2);
  assert.deepEqual(practice.stats, { shots: 0, hits: 0, downs: 0, lastTarget: null, lastZone: null, lastDamage: null });
});
