'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { newDb } = require('pg-mem');
const { createStore } = require('../server/store');
const { Table } = require('../server/game');

/** Play a few quick hands on a real Table and return its snapshot. */
function playNight(roomId, names) {
  const t = new Table(roomId, { timing: { nextHandMs: 1e9, uncontestedNextHandMs: 1e9, runoutStepMs: 0 } });
  const ids = names.map((n) => t.addPlayer(n).pid);
  t.hostCommand(ids[0], 'start');
  for (let hand = 0; hand < 5; hand++) {
    while (t.activeHand) {
      const h = t.hand;
      const pid = h.ps[h.toAct].pid;
      t.act(pid, Math.random() < 0.3 ? 'raise' : 'call', h.currentBet + h.minRaise);
    }
    t.clearTimers();
    for (const p of t.players.values()) if (p.chips === 0) t.playerCommand(p.id, 'rebuy');
    t.clearTimers();
    t.startHand();
  }
  t.destroy();
  return t;
}

async function exercise(store) {
  await store.init();
  assert.deepEqual(await store.listSessions(), []);

  const a = playNight('AAAAAA', ['Vishnu', 'Asha', 'Ravi']);
  const b = playNight('BBBBBB', ['vishnu', 'Meera']); // same person, different case
  b.createdAt += 1000;
  b.sessionKey = 'later_BBBBBB';
  // Many rapid saves of the same night coalesce; the last one wins.
  for (let i = 0; i < 20; i++) store.saveSession(a.sessionSnapshot());
  store.saveSession(b.sessionSnapshot());
  store.saveSession({ key: 'empty', hands: 0 }); // ignored
  await store.flush();

  const sessions = await store.listSessions();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].roomId, 'BBBBBB', 'newest first');
  assert.equal(sessions[1].hands, a.handNumber);
  for (const s of sessions) assert.equal(s.players.reduce((x, p) => x + p.net, 0), 0, 'net balances per night');

  const all = await store.allTime();
  const vishnu = all.find((p) => p.name.toLowerCase() === 'vishnu');
  assert.equal(vishnu.nights, 2, 'merged across nights case-insensitively');
  assert.equal(all.length, 4);
  assert.equal(all.reduce((x, p) => x + p.net, 0), 0);
  await store.close();
}

test('file storage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-store-'));
  await exercise(createStore({ dataDir: dir }));
  // reopen: data is still there
  const again = createStore({ dataDir: dir });
  await again.init();
  assert.equal((await again.listSessions()).length, 2);
});

test('postgres storage', async () => {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  await exercise(createStore({ pool }));
  const { Pool: P2 } = db.adapters.createPg();
  const again = createStore({ pool: new P2() });
  // (pg-mem can't re-run CREATE TABLE IF NOT EXISTS on an existing table; real Postgres can.)
  assert.equal((await again.listSessions()).length, 2, 'a new connection sees saved nights');
});

test('a failing database never breaks the game loop', async () => {
  const broken = { query: async () => { throw new Error('db down'); }, end: async () => {} };
  const store = createStore({ pool: broken });
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    assert.doesNotThrow(() => store.saveSession({ key: 'x', hands: 1, startedAt: 1 }));
    await store.flush();
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((e) => e.includes('db down')));
});
