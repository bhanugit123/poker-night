'use strict';
/**
 * Session storage: one record per game night (players, net, stats, full hand history).
 *
 *  - DATABASE_URL set  -> Postgres (e.g. Neon free tier). Use this on hosts without a persistent disk (Render free).
 *  - otherwise         -> JSON files in DATA_DIR/sessions (local dev, Fly.io volume, any VPS).
 *
 * Saves are fire-and-forget from the game loop, coalesced per night (only the latest snapshot is written),
 * and never throw into a live game. flush() is awaited on shutdown.
 */
const fs = require('fs');
const path = require('path');

const safeKey = (k) => String(k).replace(/[^A-Za-z0-9_-]/g, '');

function summarize(s) {
  return {
    key: s.key,
    roomId: s.roomId,
    startedAt: Number(s.startedAt),
    updatedAt: s.updatedAt,
    hands: s.hands,
    blinds: `${s.settings.smallBlind}/${s.settings.bigBlind}`,
    players: s.players
      .filter((p) => p.stats.handsPlayed > 0)
      .map((p) => ({ name: p.name, net: p.net, buyIns: p.buyIns, handsPlayed: p.stats.handsPlayed, handsWon: p.stats.handsWon, potsWon: p.stats.potsWon, biggestPot: p.stats.biggestPot }))
      .sort((a, b) => b.net - a.net),
  };
}

function aggregate(summaries) {
  const by = new Map();
  for (const s of summaries) {
    for (const p of s.players) {
      const k = p.name.toLowerCase();
      const a = by.get(k) || { name: p.name, nights: 0, net: 0, handsPlayed: 0, handsWon: 0, potsWon: 0, biggestPot: 0, bestNight: 0 };
      a.nights++;
      a.net += p.net;
      a.handsPlayed += p.handsPlayed;
      a.handsWon += p.handsWon;
      a.potsWon += p.potsWon;
      a.biggestPot = Math.max(a.biggestPot, p.biggestPot);
      a.bestNight = Math.max(a.bestNight, p.net);
      by.set(k, a);
    }
  }
  return [...by.values()].sort((a, b) => b.net - a.net);
}

// ───────── backends ─────────
function fileBackend(dataDir) {
  const dir = path.join(dataDir, 'sessions');
  return {
    label: `files in ${dir}`,
    async init() { fs.mkdirSync(dir, { recursive: true }); },
    async write(snapshot) {
      const file = path.join(dir, `${safeKey(snapshot.key)}.json`);
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(snapshot));
      await fs.promises.rename(tmp, file); // atomic replace
    },
    async readAll() {
      const out = [];
      for (const f of await fs.promises.readdir(dir)) {
        if (!f.endsWith('.json')) continue;
        try { out.push(JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8'))); }
        catch (e) { console.error(`Skipping unreadable session file ${f}:`, e.message); }
      }
      return out;
    },
    async close() {},
  };
}

function postgresBackend({ databaseUrl, pool }) {
  if (!pool) {
    const { Pool } = require('pg');
    // Pin full certificate verification (pg's current meaning of sslmode=require) so a future pg upgrade can't weaken it.
    const connectionString = String(databaseUrl).replace(/([?&])sslmode=(prefer|require|verify-ca)\b/, '$1sslmode=verify-full');
    pool = new Pool({ connectionString, max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
    pool.on('error', (e) => console.error('Postgres pool error:', e.message));
  }
  return {
    label: 'postgres',
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS poker_sessions (
        key TEXT PRIMARY KEY,
        started_at BIGINT NOT NULL,
        data JSONB NOT NULL
      )`);
    },
    async write(snapshot) {
      await pool.query(
        `INSERT INTO poker_sessions (key, started_at, data) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data`,
        [safeKey(snapshot.key), snapshot.startedAt, JSON.stringify(snapshot)],
      );
    },
    async readAll() {
      const { rows } = await pool.query('SELECT data FROM poker_sessions ORDER BY started_at DESC');
      return rows.map((r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data));
    },
    async close() { await pool.end(); },
  };
}

// ───────── store ─────────
function createStore({ databaseUrl, dataDir, pool } = {}) {
  const backend = databaseUrl || pool ? postgresBackend({ databaseUrl, pool }) : fileBackend(dataDir);
  let cache = null; // summaries, newest first
  const pending = new Map(); // key -> latest snapshot waiting to be written
  const inFlight = new Map(); // key -> promise

  async function drain(key) {
    while (pending.has(key)) {
      const snap = pending.get(key);
      pending.delete(key);
      try {
        await backend.write(snap);
        cache = null;
      } catch (e) {
        console.error(`Failed to save session ${key}:`, e.message); // never crash a live game over storage
      }
    }
    inFlight.delete(key);
  }

  const store = {
    label: backend.label,
    init: () => backend.init(),

    /** Queue a save. Returns immediately; at most one write per night in flight, latest snapshot wins. */
    saveSession(snapshot) {
      if (!snapshot || !snapshot.hands) return; // nothing dealt -> nothing to save
      pending.set(snapshot.key, snapshot);
      if (!inFlight.has(snapshot.key)) inFlight.set(snapshot.key, drain(snapshot.key));
    },

    async flush() {
      while (inFlight.size) await Promise.all([...inFlight.values()]);
    },

    async listSessions() {
      if (!cache) cache = (await backend.readAll()).map(summarize).sort((a, b) => b.startedAt - a.startedAt);
      return cache;
    },

    async allTime() {
      return aggregate(await store.listSessions());
    },

    async close() {
      await store.flush();
      await backend.close();
    },
  };
  return store;
}

module.exports = { createStore, summarize, aggregate };
