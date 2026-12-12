'use strict';
const path = require('path');
const fs = require('fs');
// Load local env files (written by `neon init`). Real environment variables (e.g. on Render) take precedence.
for (const f of ['.env.local', '.env']) {
  const file = path.join(__dirname, '..', f);
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Table, GameError } = require('./game');
const { createStore } = require('./store');

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 20;
const IDLE_ROOM_MS = 1000 * 60 * 60 * 3; // drop rooms idle for 3h with nobody connected
// PN_FAST=1 shortens dealer pauses (used by integration tests).
const TIMING = process.env.PN_FAST ? { nextHandMs: 250, uncontestedNextHandMs: 150, runoutStepMs: 40 } : undefined;
// One shared password for the whole site (set it as a secret on the host). Empty = open.
const TABLE_PASSWORD = process.env.TABLE_PASSWORD || '';
const MAX_PASSWORD_FAILS = 5;

const sha = (s) => crypto.createHash('sha256').update(String(s ?? '')).digest();
const passwordOk = (pw) => !TABLE_PASSWORD || crypto.timingSafeEqual(sha(pw), sha(TABLE_PASSWORD));

const store = createStore({
  databaseUrl: process.env.DATABASE_URL,
  dataDir: path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data')),
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));
app.get('/api/config', (_req, res) => res.json({ passwordRequired: !!TABLE_PASSWORD }));

/** @type {Map<string, Table>} */
const rooms = new Map();

function roomCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  let s = '';
  for (let i = 0; i < 6; i++) s += A[crypto.randomInt(A.length)];
  return s;
}

function cleanName(n) {
  return String(n || '').replace(/[^\p{L}\p{N} _.\-']/gu, '').trim().slice(0, 16);
}

function broadcast(table) {
  const ids = io.sockets.adapter.rooms.get(table.id);
  if (!ids) return;
  for (const id of ids) {
    const s = io.sockets.sockets.get(id);
    if (s && s.data.pid) s.emit('state', table.publicState(s.data.pid));
  }
}

function connectedCount(table, pid) {
  const ids = io.sockets.adapter.rooms.get(table.id);
  if (!ids) return 0;
  let n = 0;
  for (const id of ids) if (io.sockets.sockets.get(id)?.data.pid === pid) n++;
  return n;
}

io.on('connection', (socket) => {
  // Every client event goes through here: errors are returned to the caller via ack, never crash the server.
  const handle = (fn) => async (payload, cb) => {
    const ack = typeof cb === 'function' ? cb : () => {};
    try {
      ack({ ok: true, ...((await fn(payload || {})) || {}) });
    } catch (e) {
      if (!(e instanceof GameError)) console.error(e);
      ack({ ok: false, error: e instanceof GameError ? e.message : e.message || 'Server error' });
    }
  };
  const ctx = () => {
    const t = rooms.get(socket.data.roomId);
    if (!t || !socket.data.pid) throw new GameError('You are not in a room');
    return { t, pid: socket.data.pid };
  };
  const detach = () => {
    const t = rooms.get(socket.data.roomId);
    if (!t) return;
    socket.leave(t.id);
    const pid = socket.data.pid;
    socket.data.roomId = null;
    socket.data.pid = null;
    if (connectedCount(t, pid) === 0) t.setConnected(pid, false);
  };
  const attach = (t, pid) => {
    if (socket.data.roomId) detach();
    socket.data.roomId = t.id;
    socket.data.pid = pid;
    socket.join(t.id);
  };

  const requirePassword = (pw) => {
    if (passwordOk(pw)) return;
    socket.data.fails = (socket.data.fails || 0) + 1;
    if (socket.data.fails >= MAX_PASSWORD_FAILS) setTimeout(() => socket.disconnect(true), 50); // slow down guessing
    throw new GameError('Wrong table password');
  };

  socket.on('createRoom', handle(({ name, settings, password }) => {
    requirePassword(password);
    const clean = cleanName(name);
    if (!clean) throw new GameError('Please enter your name');
    if (rooms.size >= MAX_ROOMS) throw new GameError('Server is at capacity, try later');
    let id;
    do id = roomCode(); while (rooms.has(id));
    const t = new Table(id, { onChange: () => broadcast(t), onHandEnd: () => store.saveSession(t.sessionSnapshot()), settings: settings || undefined, timing: TIMING });
    rooms.set(id, t);
    const { pid, token } = t.addPlayer(clean);
    attach(t, pid);
    t.emit();
    return { roomId: id, token, pid, name: t.players.get(pid).name };
  }));

  socket.on('joinRoom', handle(({ roomId, name, token, password }) => {
    const t = rooms.get(String(roomId || '').trim().toUpperCase());
    if (!t) throw new GameError('Room not found. Check the invite code');
    let pid = t.pidForToken(token);
    let tok = token;
    if (pid) {
      // A valid per-player token proves they already passed the password check.
      attach(t, pid);
      t.rejoin(pid);
      t.setConnected(pid, true);
    } else {
      requirePassword(password);
      const clean = cleanName(name);
      if (!clean) throw new GameError('Please enter your name');
      ({ pid, token: tok } = t.addPlayer(clean));
      attach(t, pid);
    }
    t.emit();
    return { roomId: t.id, token: tok, pid, name: t.players.get(pid).name };
  }));

  socket.on('action', handle(({ type, amount }) => { const { t, pid } = ctx(); t.act(pid, type, amount); }));
  socket.on('host', handle(({ cmd, settings, target }) => { const { t, pid } = ctx(); t.hostCommand(pid, cmd, { settings, target }); }));
  socket.on('player', handle(({ cmd, seat }) => {
    const { t, pid } = ctx();
    t.playerCommand(pid, cmd, { seat });
    if (cmd === 'leave') detach();
  }));
  socket.on('chat', handle(({ text }) => { const { t, pid } = ctx(); t.addChat(pid, text); }));
  socket.on('sessions', handle(async () => {
    ctx(); // only players at a table can read results
    return { sessions: (await store.listSessions()).slice(0, 30), allTime: await store.allTime() };
  }));
  socket.on('disconnect', () => {
    const t = rooms.get(socket.data.roomId);
    if (t && socket.data.pid && connectedCount(t, socket.data.pid) === 0) t.setConnected(socket.data.pid, false);
  });
});

setInterval(() => {
  for (const [id, t] of rooms) {
    const anyone = [...t.players.values()].some((p) => p.connected);
    if (!anyone && Date.now() - t.lastActivity > IDLE_ROOM_MS) {
      store.saveSession(t.sessionSnapshot());
      t.destroy();
      rooms.delete(id);
      console.log(`Room ${id} closed (idle).`);
    }
  }
}, 60_000).unref();

store.init().then(
  () => server.listen(PORT, () => console.log(`♠ Poker Night running on http://localhost:${PORT} (storage: ${store.label}, password: ${TABLE_PASSWORD ? 'on' : 'OFF'})`)),
  (e) => { console.error('Storage init failed:', e.message); process.exit(1); },
);

// Graceful shutdown (deploys, free-tier spin-down): save every table first, then exit.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const t of rooms.values()) store.saveSession(t.sessionSnapshot());
    const timeout = setTimeout(() => process.exit(0), 8000);
    try { await store.close(); } catch (e) { console.error(e.message); }
    clearTimeout(timeout);
    process.exit(0);
  });
}

module.exports = { server, io, rooms };
