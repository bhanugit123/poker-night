'use strict';
/** End-to-end: real server process + 4 socket clients playing hands, inviting, reconnecting. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 3000 + Math.floor(Math.random() * 1000) + 3000;
const URL = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-test-'));
const PASSWORD = 'friday-night';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
      // DATABASE_URL='' keeps tests on temp files even if .env.local points at a real Neon database.
      env: { ...process.env, PORT: String(PORT), PN_FAST: '1', DATA_DIR, TABLE_PASSWORD: PASSWORD, DATABASE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(proc); });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
}
const call = (s, ev, payload) => new Promise((r) => s.emit(ev, payload, r));
const connect = () => new Promise((resolve, reject) => {
  const s = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  s.on('connect', () => resolve(s));
  s.on('connect_error', (e) => { s.close(); reject(new Error(`cannot connect to test server: ${e.message}`)); });
});

test('4 friends: invite, play hands in real time, reconnect', { timeout: 30000 }, async () => {
  let server = await startServer();
  const clients = [];
  try {
    const names = ['Vishnu', 'Asha', 'Ravi', 'Meera'];
    const latest = new Map();
    const leaks = [];
    const autoplay = (s) => {
      s.on('state', (st) => {
        latest.set(s, st);
        // Privacy check: during betting, only my own cards may be visible.
        if (st.hand && !st.hand.finished && st.hand.toAct !== null) {
          for (const seat of st.seats) {
            if (seat && seat.pid !== st.you && seat.cards && seat.cards.some((c) => c !== '??')) leaks.push(seat);
          }
        }
        if (st.actions) {
          const a = st.actions;
          const type = a.canCheck ? 'check' : 'call';
          setTimeout(() => s.emit('action', { type }, () => {}), 5);
        }
      });
    };

    const host = await connect();
    clients.push(host);
    autoplay(host);
    const noPw = await call(host, 'createRoom', { name: names[0] });
    assert.equal(noPw.ok, false, 'password required to create');
    assert.match(noPw.error, /password/);
    const created = await call(host, 'createRoom', { name: names[0], password: PASSWORD, settings: { smallBlind: 5, bigBlind: 10, startingStack: 500, turnSeconds: 15 } });
    assert.ok(created.ok, created.error);
    assert.match(created.roomId, /^[A-Z2-9]{6}$/);

    const bad = await call(host, 'joinRoom', { roomId: 'ZZZZZZ', name: 'x' });
    assert.equal(bad.ok, false);

    const joined = [];
    for (const n of names.slice(1)) {
      const s = await connect();
      clients.push(s);
      autoplay(s);
      const wrong = await call(s, 'joinRoom', { roomId: created.roomId, name: n, password: 'guess' });
      assert.equal(wrong.ok, false, 'wrong password rejected');
      const r = await call(s, 'joinRoom', { roomId: created.roomId.toLowerCase(), name: n, password: PASSWORD });
      assert.ok(r.ok, r.error);
      joined.push(r);
    }

    // Non-host can't start
    const denied = await call(clients[1], 'host', { cmd: 'start' });
    assert.equal(denied.ok, false);
    assert.ok((await call(host, 'host', { cmd: 'start' })).ok);

    const waitFor = async (pred, ms = 15000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const st = latest.get(host);
        if (st && pred(st)) return st;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error('timeout waiting for condition');
    };

    await waitFor((st) => st.handNumber >= 3);

    // Reconnect: Ravi drops and comes back with his token -> same identity & seat.
    const ravi = clients[2];
    const raviPid = joined[1].pid;
    ravi.disconnect();
    await waitFor((st) => st.leaderboard.find((p) => p.pid === raviPid)?.connected === false, 5000);
    const ravi2 = await connect();
    clients[2] = ravi2;
    autoplay(ravi2);
    const back = await call(ravi2, 'joinRoom', { roomId: created.roomId, token: joined[1].token });
    assert.ok(back.ok);
    assert.equal(back.pid, raviPid);

    // Chat
    assert.ok((await call(clients[3], 'chat', { text: 'nice hand!' })).ok);

    const st = await waitFor((s) => s.handNumber >= 6 && s.history.length >= 5);
    const chips = st.leaderboard.reduce((a, p) => a + p.chips, 0) + (st.hand && !st.hand.finished ? st.hand.totalPot : 0);
    assert.equal(chips, 2000, 'all chips accounted for');
    assert.equal(st.leaderboard.length, 4);
    assert.ok(st.chat.some((m) => m.text === 'nice hand!'));
    assert.equal(leaks.length, 0, 'no hole cards leaked');
    assert.ok(st.leaderboard.find((p) => p.pid === raviPid).connected);

    // Results are saved after every hand and readable by players at the table.
    const saved = await call(host, 'sessions', {});
    assert.ok(saved.ok);
    assert.equal(saved.allTime.length, 4);
    assert.ok(saved.sessions[0].hands >= 5);
    assert.equal(saved.allTime.reduce((a, p) => a + p.net, 0), 0, 'winnings and losses balance out');
    const outsider = await connect();
    clients.push(outsider);
    assert.equal((await call(outsider, 'sessions', {})).ok, false, 'outsiders cannot read results');

    // Survives a restart: kill the server, start again, data is still on disk.
    clients.forEach((c) => c.disconnect());
    clients.length = 0;
    server.kill('SIGTERM');
    await new Promise((r) => server.on('exit', r));
    const files = fs.readdirSync(path.join(DATA_DIR, 'sessions')).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const night = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sessions', files[0]), 'utf8'));
    assert.ok(night.history.length >= 5);
    assert.equal(JSON.stringify(night).includes('token'), false, 'no secrets on disk');
    server = await startServer();
    const again = await connect();
    clients.push(again);
    const r2 = await call(again, 'createRoom', { name: 'Vishnu', password: PASSWORD });
    assert.ok(r2.ok);
    const after = await call(again, 'sessions', {});
    assert.equal(after.sessions.length, 1, 'previous night still listed after restart');
    assert.ok(after.allTime.find((p) => p.name === 'Asha'));
  } finally {
    clients.forEach((c) => c.disconnect());
    server.kill();
  }
});
