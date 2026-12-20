import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Room } from '../server/room';
import type { ClientMessage, PlayerInput, ServerMessage } from '../shared/protocol';
import { RIFLE_RELOAD_MS } from '../shared/simulation';

type Message<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

async function eventually<T>(get: () => T | undefined, failure: () => string, limit = 6000): Promise<T> {
  const stop = performance.now() + limit;
  do {
    const value = get();
    if (value !== undefined) return value;
    await delay(10);
  } while (performance.now() < stop);
  throw new Error(failure());
}

class Peer {
  private messages: ServerMessage[] = [];
  private sequence = 0;

  constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => { this.messages.push(JSON.parse(raw.toString()) as ServerMessage); });
    socket.on('error', () => {});
  }

  send(message: ClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  input(roundId: number, values: Partial<PlayerInput> = {}): void {
    this.send({
      type: 'input',
      input: {
        seq: ++this.sequence, roundId, moveX: 0, moveZ: 0, yaw: 0, pitch: 0,
        weapon: 'rifle', fire: false, reload: false, ...values,
      },
    });
  }

  receive<T extends ServerMessage['type']>(
    type: T, predicate: (message: Message<T>) => boolean = () => true,
  ): Promise<Message<T>> {
    return eventually(
      () => {
        const index = this.messages.findIndex((message) => message.type === type && predicate(message as Message<T>));
        if (index >= 0) return this.messages.splice(index, 1)[0] as Message<T>;
      },
      () => {
        const snapshot = this.messages.filter((message) => message.type === 'snapshot').at(-1);
        return `No matching ${type}. Last state: ${JSON.stringify(snapshot)}`;
      },
    );
  }
}

test('invite, authoritative firefight, result, rematch, and reconnect', { timeout: 25000 }, async (t) => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', FIREFIGHT_WIN_SCORE: '1', FIREFIGHT_COUNTDOWN_MS: '150' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  let output = '';
  child.stdout.on('data', (part) => { output += String(part); });
  child.stderr.on('data', (part) => { output += String(part); });
  const port = await eventually(() => /listening on port (\d+)/.exec(output)?.[1], () => output || 'Server did not start');
  const base = `127.0.0.1:${port}`;
  assert.deepEqual(await fetch(`http://${base}/healthz`).then((response) => response.json()), { status: 'ok' });

  async function connect(): Promise<Peer> {
    const socket = new WebSocket(`ws://${base}/ws`, { origin: `http://${base}` });
    t.after(() => socket.terminate());
    const peer = new Peer(socket);
    await once(socket, 'open');
    return peer;
  }

  const a = await connect();
  const b = await connect();
  const stranger = await connect();

  stranger.send({ type: 'join', code: 'BADABC' });
  assert.match((await stranger.receive('error')).message, /邀请码/);
  a.send({ type: 'create' });
  const first = await a.receive('joined');
  assert.match(first.code, /^[A-Z2-9]{6}$/);
  b.send({ type: 'join', code: first.code.toLowerCase() });
  const second = await b.receive('joined');
  assert.equal(second.code, first.code);
  assert.notEqual(second.playerId, first.playerId);
  stranger.send({ type: 'join', code: first.code });
  assert.match((await stranger.receive('error')).message, /房间已满/);
  await a.receive('snapshot', ({ phase, players }) => phase === 'waiting' && players.length === 2);
  a.send({ type: 'ready', ready: true });
  b.send({ type: 'ready', ready: true });
  const playing = await a.receive('snapshot', ({ phase }) => phase === 'playing');
  const roundId = playing.roundId;
  assert.ok(playing.tick && playing.tick > 0);
  assert.deepEqual(playing.players.map(({ hp, score }) => [hp, score]), [[100, 0], [100, 0]]);

  a.input(roundId, { fire: true });
  const covered = await a.receive('shot', (message) => message.playerId === first.playerId);
  const followUp = await a.receive('shot', (message) => message.playerId === first.playerId);
  a.input(roundId);
  assert.equal(covered.direction.y, 0);
  assert.ok(followUp.weapon === 'rifle' && followUp.direction.y > 0 && followUp.recoil.y > followUp.direction.y);
  const wall = await a.receive('impact', ({ projectileId }) => projectileId === covered.projectileId);
  assert.equal(wall.targetId, null);
  assert.equal(wall.zone, null);

  a.input(roundId, { reload: true });
  const reloading = await a.receive('snapshot', ({ players }) =>
    players.some((player) => player.id === first.playerId && player.reloading));
  const loading = reloading.players.find(({ id }) => id === first.playerId)!;
  assert.ok(reloading.tick && reloading.tick > playing.tick);
  assert.ok(loading.reloadRemainingMs && loading.reloadRemainingMs <= RIFLE_RELOAD_MS);
  a.input(roundId, { weapon: 'knife' });
  const switched = await a.receive('snapshot', ({ players }) =>
    players.some((player) => player.id === first.playerId && player.weapon === 'knife'));
  const knifePlayer = switched.players.find(({ id }) => id === first.playerId)!;
  assert.equal(knifePlayer.reloadRemainingMs, undefined);
  assert.equal(knifePlayer.ammo, loading.ammo);

  // Move both players into the same side corridor to get a clear in-game shot.
  const strafe = setInterval(() => {
    a.input(roundId, { moveX: 1 });
    b.input(roundId, { moveX: -1, yaw: Math.PI });
  }, 33);
  try {
    await a.receive('snapshot', ({ players }) => players.every(({ x }) => x >= 6.5));
  } finally {
    clearInterval(strafe);
    a.input(roundId);
    b.input(roundId, { yaw: Math.PI });
  }
  const positioned = await a.receive('snapshot', ({ players }) =>
    players.every(({ x, vx }) => x >= 6.5 && Math.abs(vx) < 0.01));
  const shooter = positioned.players.find(({ id }) => id === first.playerId)!;
  const opponent = positioned.players.find(({ id }) => id === second.playerId)!;
  assert.equal(opponent.hp, 100);
  const yaw = Math.atan2(shooter.x - opponent.x, shooter.z - opponent.z);
  a.input(roundId, { fire: true, yaw });
  const hit = await a.receive('impact', ({ targetId }) => targetId === second.playerId);
  assert.equal(hit.zone, 'head');
  const finished = await b.receive('snapshot', ({ phase }) => phase === 'result');
  assert.equal(finished.winner, first.playerId);
  assert.deepEqual(finished.players.map(({ hp, score }) => [hp, score]), [[100, 1], [0, 0]]);

  a.send({ type: 'setTargetScore', targetScore: 9 });
  const next = await b.receive('snapshot', (state) => state.phase === 'result' && state.targetScore === 9);
  assert.equal(next.hostId, first.playerId);
  assert.equal(next.winner, finished.winner);
  a.send({ type: 'ready', ready: true });
  b.send({ type: 'ready', ready: true });
  const rematch = await a.receive('snapshot', ({ phase, roundId: id }) => phase === 'playing' && id > roundId);
  assert.equal(rematch.round, 1);
  assert.equal(rematch.targetScore, 9);
  assert.deepEqual(rematch.players.map(({ hp, score }) => [hp, score]), [[100, 0], [100, 0]]);

  b.socket.terminate();
  await a.receive('snapshot', ({ phase }) => phase === 'paused');
  const returning = await connect();
  returning.send({ type: 'reconnect', code: first.code, token: second.token });
  assert.equal((await returning.receive('joined')).playerId, second.playerId);
  const resumed = await a.receive('snapshot', ({ phase, roundId: id }) => phase === 'playing' && id > rematch.roundId);
  assert.equal(resumed.round, 1);
  assert.equal(resumed.targetScore, 9);
  returning.send({ type: 'leave' });
  const forfeit = await a.receive('snapshot', ({ phase, roundId: id }) => phase === 'result' && id === resumed.roundId);
  assert.equal(forfeit.winner, first.playerId);
});

function observeRoom() {
  let latest: Message<'snapshot'>;
  const socket = {
    readyState: WebSocket.OPEN, bufferedAmount: 0,
    send(data: string) {
      const message = JSON.parse(data) as ServerMessage;
      if (message.type === 'snapshot') latest = message;
    },
  } as unknown as WebSocket;
  return { socket, snapshot: () => latest };
}

test('only the current host can change the room score and both players must accept the new rules', () => {
  const options = { countdownMs: 150, roundMs: 75000, targetScore: 5 };
  const room = new Room('SCORES', options);
  const { socket, snapshot } = observeRoom();
  const host = room.add(observeRoom().socket)!;
  const guest = room.add(socket)!;
  room.setReady(guest, true, 1000);
  assert.equal(snapshot().hostId, host.view.id);
  room.setTargetScore(guest, 9, 1001);
  for (const invalid of [0, 6, 13, '7', null]) room.setTargetScore(host, invalid, 1002);
  room.setTargetScore(host, 5, 1002);
  room.publish(1003);
  assert.equal(snapshot().targetScore, 5);
  assert.equal(guest.view.ready, true);

  room.setTargetScore(host, 7, 1004);
  assert.equal(snapshot().targetScore, 7);
  assert.equal(guest.view.ready, false);
  room.setReady(guest, true, 1005, 5);
  assert.equal(guest.view.ready, false);
  const otherRoom = new Room('SECOND', options);
  const other = observeRoom();
  otherRoom.add(other.socket);
  otherRoom.publish(1006);
  assert.equal(other.snapshot().targetScore, 5);

  room.detach(host, 1007, false);
  assert.equal(snapshot().hostId, host.view.id);
  assert.equal(room.restore(observeRoom().socket, host.token, 1008), host);
  room.detach(host, 1009, true);
  const newcomer = room.add(observeRoom().socket)!;
  assert.equal(newcomer.view.slot, 0);
  room.setTargetScore(guest, 11, 1010);
  assert.equal(snapshot().hostId, guest.view.id);
  assert.equal(snapshot().targetScore, 11);
});

test('a match locks its target at countdown and ends on exactly 5, 7, 9 or 11 points', () => {
  for (const target of [5, 7, 9, 11]) {
    const { socket, snapshot } = observeRoom();
    const room = new Room('TARGET', { countdownMs: 150, roundMs: 75000, targetScore: 5 });
    const host = room.add(socket)!;
    room.setTargetScore(host, target, 0);
    const guest = room.add({ readyState: WebSocket.CONNECTING } as WebSocket)!;
    let now = 1000;
    room.setReady(host, true, now, target);
    room.setReady(guest, true, now, target);
    const alternative = target === 5 ? 7 : 5;
    for (let score = 1; score <= target; score++) {
      room.setTargetScore(host, alternative, now);
      room.step(now += 150);
      room.setTargetScore(host, alternative, now);
      guest.view.hp = 0;
      room.step(now += 33);
      room.publish(now);
      const state = snapshot();
      assert.equal(state.targetScore, target);
      assert.equal(state.players[0].score, score);
      assert.equal(state.phase, score === target ? 'result' : 'roundEnd');
      assert.equal(state.winner, score === target ? host.view.id : null);
      if (score < target) {
        room.setTargetScore(host, alternative, now);
        room.step(now += 2000);
      }
    }
    room.setReady(host, true, now);
    room.setReady(guest, true, now);
    assert.equal(snapshot().targetScore, target);
    assert.equal(snapshot().players[0].score, 0);
  }
});

test('the room awards a round for an off-center knife backstab on a full-health opponent', () => {
  const room = new Room('KNIFET', { countdownMs: 150, roundMs: 75000, targetScore: 1 });
  const socket = { readyState: WebSocket.CONNECTING } as WebSocket;
  const attacker = room.add(socket)!;
  const opponent = room.add(socket)!;
  room.setReady(attacker, true, 1000);
  room.setReady(opponent, true, 1000);
  room.step(1150);
  Object.assign(attacker.view, { x: -2, z: 12 });
  Object.assign(opponent.view, { x: -2, z: 10, yaw: 0 });

  room.receiveInput(attacker, {
    seq: 1, roundId: 1, moveX: 0, moveZ: 0, yaw: Math.PI / 9, pitch: 0, fire: true, reload: false, weapon: 'knife',
  }, 1151);
  room.step(1183);

  assert.equal(opponent.view.hp, 0);
  assert.equal(attacker.view.score, 1);
});
