import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { Room } from '../server/room';
import { aimDirection } from '../shared/combat';
import { TICK_SECONDS, type PlayerInput, type ServerMessage } from '../shared/protocol';
import { RIFLE_MAGAZINE } from '../shared/simulation';

function command(seq: number, values: Partial<PlayerInput> = {}): PlayerInput {
  return { seq, roundId: 1, moveX: 0, moveZ: 0, yaw: 0, pitch: 0, weapon: 'rifle', fire: true, reload: false, ...values };
}

function startRoom() {
  const messages: ServerMessage[] = [];
  const recordingSocket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(message: string) { messages.push(JSON.parse(message) as ServerMessage); },
  } as unknown as WebSocket;
  const room = new Room('FLIGHT', { countdownMs: 150, roundMs: 75000, targetScore: 5 });
  const shooter = room.add(recordingSocket)!;
  const target = room.add({ readyState: WebSocket.CONNECTING } as WebSocket)!;
  room.setReady(shooter, true, 1000);
  room.setReady(target, true, 1000);
  room.step(1150);
  return { room, shooter, target, messages };
}

test('a tap behind delayed movement fires on the next tick with the aim at press time', () => {
  const { room, shooter, messages } = startRoom();
  for (let seq = 1; seq <= 6; seq++) {
    room.receiveInput(shooter, command(seq, { fire: false, moveX: 1 }), 1151);
  }
  const press = command(7, { yaw: .25, pitch: .13 });
  room.receiveInput(shooter, press, 1152);
  for (let seq = 8; seq <= 19; seq++) {
    room.receiveInput(shooter, command(seq, { fire: false, yaw: 1 }), 1153);
  }
  room.step(1183);
  const shot = messages.find(message => message.type === 'shot');
  assert.ok(shot);
  assert.deepEqual(shot.direction, aimDirection({ ...shooter.view, ...press }));
  assert.equal(shooter.view.ack, 19);
  assert.equal(shooter.view.yaw, 1);
  assert.equal(shooter.view.x, 0);
  room.receiveInput(shooter, press, 1184);
  room.step(1350);
  assert.equal(shooter.view.ammo, RIFLE_MAGAZINE - 1);
});

test('a release beats buffered held inputs and reload survives the next movement update', () => {
  const { room, shooter, messages } = startRoom();
  room.receiveInput(shooter, command(1), 1151);
  room.step(1183);
  for (let seq = 2; seq <= 7; seq++) {
    room.receiveInput(shooter, command(seq, { moveX: 1 }), 1340);
  }
  room.receiveInput(shooter, command(8, { fire: false, moveX: 1 }), 1341);
  room.step(1350);
  assert.equal(messages.filter(message => message.type === 'shot').length, 1);
  assert.equal(shooter.view.ack, 8);
  assert.ok(shooter.view.x > 0 && shooter.view.x < .03);
  room.receiveInput(shooter, command(9, { fire: false, reload: true }), 1351);
  room.receiveInput(shooter, command(10), 1352);
  room.step(1383);
  assert.equal(shooter.view.reloading, true);
  assert.equal(shooter.view.ammo, RIFLE_MAGAZINE - 1);
  room.receiveInput(shooter, command(11, { weapon: 'knife', fire: false }), 1384);
  room.receiveInput(shooter, command(12, { fire: false }), 1385);
  room.step(1416);
  assert.equal(shooter.view.reloading, false);
});

test('a burst of trigger changes cannot bypass cooldown or keep firing after input expires', () => {
  const { room, shooter, messages } = startRoom();
  for (let seq = 1; seq <= 5; seq++) {
    room.receiveInput(shooter, command(seq, { fire: seq % 2 === 1 }), 1151);
  }
  room.step(1183);
  room.step(1316);
  assert.equal(shooter.view.ammo, RIFLE_MAGAZINE - 1);
  room.step(1350);
  assert.equal(shooter.view.ammo, RIFLE_MAGAZINE - 2);
  room.step(1517);
  assert.equal(messages.filter(message => message.type === 'shot').length, 2);
  assert.equal(shooter.input, null);
});

test('the server reports traveled distance and stops it at the first collision', () => {
  for (const targetZ of [9.5, 5]) {
    const { room, shooter, target, messages } = startRoom();
    Object.assign(shooter.view, { x: 6, z: 11 });
    Object.assign(target.view, { x: 6, z: targetZ });

    room.receiveInput(shooter, command(1), 1151);
    room.step(1183);
    room.publish(1183);
    const shot = messages.find(message => message.type === 'shot');
    const snapshot = messages.filter(message => message.type === 'snapshot').at(-1);
    assert.ok(shot?.traveled && snapshot);
    if (targetZ === 5) {
      assert.equal(shot.traveled, shot.speed * TICK_SECONDS);
      assert.equal(snapshot.projectiles?.length, 1);
      assert.equal(snapshot.projectiles[0].projectileId, shot.projectileId);
      assert.ok(Math.abs(snapshot.projectiles[0].traveled - shot.traveled) < 1e-9);
      room.step(1216);
    } else {
      assert.deepEqual(snapshot.projectiles, []);
    }

    const impact = messages.find(message => message.type === 'impact');
    assert.equal(impact?.projectileId, shot.projectileId);
    assert.equal(impact?.targetId, target.view.id);
    assert.deepEqual({ x: impact.point.x, y: impact.point.y }, { x: shot.origin.x, y: shot.origin.y });
    const hitDistance = shot.origin.z - impact.point.z;
    if (targetZ === 5) {
      assert.ok(hitDistance > shot.traveled && hitDistance < 2 * shot.traveled);
    } else {
      assert.ok(Math.abs(hitDistance - shot.traveled) < 1e-9);
      assert.ok(shot.traveled < shot.speed * TICK_SECONDS);
    }
  }
});
