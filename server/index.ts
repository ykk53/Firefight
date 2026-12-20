import { randomInt } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { TARGET_SCORES, TICK_RATE } from '../shared/protocol';
import { Room, send, type Participant } from './room';

const STATIC_ROOT = fileURLToPath(new URL('../dist/', import.meta.url));
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

type Peer = {
  room?: Room;
  player?: Participant;
  lastPong: number;
  windowOpened: number;
  messageCount: number;
};

function readSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const port = readSetting('PORT', 4173, 0, 65535);
const maxRooms = readSetting('FIREFIGHT_MAX_ROOMS', 64, 1, 500);
const roomOptions = {
  countdownMs: readSetting('FIREFIGHT_COUNTDOWN_MS', 3000, 100, 10000),
  roundMs: readSetting('FIREFIGHT_ROUND_MS', 75000, 1000, 180000),
  targetScore: readSetting('FIREFIGHT_WIN_SCORE', TARGET_SCORES[0], 1, 20),
};
const rooms = new Map<string, Room>();
const peers = new Map<WebSocket, Peer>();
const transport = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false });

function newCode(): string {
  let code = '';
  do {
    code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function join(socket: WebSocket, peer: Peer, room: Room, player: Participant, now: number): void {
  peer.room = room;
  peer.player = player;
  send(socket, { type: 'joined', code: room.code, playerId: player.view.id, token: player.token });
  room.publish(now);
}

function leave(peer: Peer, now: number, voluntary: boolean): void {
  const { room, player } = peer;
  if (!room || !player) return;
  room.detach(player, now, voluntary);
  delete peer.room;
  delete peer.player;
  if (!room.participants.size) rooms.delete(room.code);
}

function error(socket: WebSocket, message: string): void {
  send(socket, { type: 'error', message });
}

function acceptMessage(socket: WebSocket, peer: Peer, message: Record<string, unknown>, now: number): void {
  if (message.type === 'leave') {
    leave(peer, now, true);
    return;
  }
  if (message.type === 'ready' || message.type === 'setTargetScore' || message.type === 'input') {
    if (!peer.room || !peer.player) return;
    if (message.type === 'setTargetScore') {
      peer.room.setTargetScore(peer.player, message.targetScore, now);
    } else if (message.type === 'ready' && typeof message.ready === 'boolean') {
      peer.room.setReady(peer.player, message.ready, now, message.targetScore);
    } else if (message.type === 'input') {
      peer.room.receiveInput(peer.player, message.input, now);
    }
    return;
  }
  if (message.type !== 'create' && message.type !== 'join' && message.type !== 'reconnect') return;
  if (peer.room) return error(socket, '当前已在房间中。');

  if (message.type === 'create') {
    if (rooms.size >= maxRooms) return error(socket, '当前房间已满，请稍后再试。');
    const code = newCode();
    const room = new Room(code, roomOptions);
    const player = room.add(socket);
    if (!player) return error(socket, '创建失败，请重新创建。');
    rooms.set(code, room);
    join(socket, peer, room, player, now);
    return;
  }

  const code = typeof message.code === 'string' ? message.code.trim().toUpperCase() : '';
  const room = rooms.get(code);
  if (!room) return error(socket, '邀请码无效或房间已关闭。');
  const player = message.type === 'reconnect'
    ? (typeof message.token === 'string' ? room.restore(socket, message.token, now) : null)
    : room.add(socket);
  if (!player) return error(socket, message.type === 'reconnect' ? '重连已失效，请重新加入。' : '此房间已满或对局进行中。');
  join(socket, peer, room, player, now);
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const rawPath = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (rawPath === '/healthz') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : '{"status":"ok"}');
    return;
  }

  let path: string;
  try {
    const name = decodeURIComponent(rawPath);
    path = resolve(STATIC_ROOT, `.${name === '/' ? '/index.html' : name}`);
    if (!path.startsWith(resolve(STATIC_ROOT) + sep)) throw new Error('Invalid path');
    const file = await stat(path);
    if (!file.isFile()) throw new Error('Not a file');
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': file.size,
      'Cache-Control': rawPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  if (request.method === 'HEAD') {
    response.end();
  } else {
    createReadStream(path).once('error', () => response.destroy()).pipe(response);
  }
}

const server = createServer((request, response) => {
  void respond(request, response).catch(() => {
    if (!response.headersSent) response.writeHead(400);
    response.end();
  });
});

server.on('upgrade', (request, socket, head) => {
  try {
    const origin = request.headers.origin;
    if (origin) {
      const appHost = new URL(origin).host.toLowerCase();
      const hosts = [request.headers.host, request.headers['x-forwarded-host']].flat().map((host) => host?.toLowerCase());
      if (!appHost || !hosts.includes(appHost)) return socket.destroy();
    }
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== '/ws' ||
        peers.size >= maxRooms * 2 + 32) return socket.destroy();
  } catch {
    return socket.destroy();
  }
  transport.handleUpgrade(request, socket, head, (connection) => transport.emit('connection', connection));
});

transport.on('connection', (socket: WebSocket) => {
  const now = performance.now();
  const peer: Peer = { lastPong: now, windowOpened: now, messageCount: 0 };
  peers.set(socket, peer);
  socket.on('error', () => socket.terminate());
  socket.on('pong', () => { peer.lastPong = performance.now(); });
  socket.on('close', () => {
    leave(peer, performance.now(), false);
    peers.delete(socket);
  });
  socket.on('message', (raw, binary) => {
    const time = performance.now();
    if (time - peer.windowOpened >= 1000) {
      peer.windowOpened = time;
      peer.messageCount = 0;
    }
    if (binary || ++peer.messageCount > 120) return;
    try {
      const message: unknown = JSON.parse(raw.toString());
      if (message && typeof message === 'object') acceptMessage(socket, peer, message as Record<string, unknown>, time);
    } catch (exception) {
      if (!(exception instanceof SyntaxError)) console.error(exception);
    }
  });
});

const stepMs = 1000 / TICK_RATE;
let lastStep = performance.now();
const simulation = setInterval(() => {
  const now = performance.now();
  lastStep = Math.max(lastStep, now - stepMs * 5);
  while (now - lastStep >= stepMs) {
    lastStep += stepMs;
    for (const room of rooms.values()) {
      room.step(lastStep);
      if (!room.participants.size) rooms.delete(room.code);
    }
  }
}, 8);
const snapshots = setInterval(() => {
  const now = performance.now();
  for (const room of rooms.values()) room.publish(now);
}, 50);
const heartbeat = setInterval(() => {
  const now = performance.now();
  for (const [socket, peer] of peers) {
    if (now - peer.lastPong > 25000) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.ping();
  }
}, 10000);

function shutdown(): void {
  clearInterval(simulation);
  clearInterval(snapshots);
  clearInterval(heartbeat);
  for (const socket of peers.keys()) socket.terminate();
  transport.close();
  server.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
server.on('error', (exception) => {
  console.error(exception);
  process.exitCode = 1;
  shutdown();
});
server.listen(port, process.env.HOST || '0.0.0.0', () => {
  const address = server.address();
  console.info(`Firefight is listening on port ${typeof address === 'object' && address ? address.port : port}`);
});
