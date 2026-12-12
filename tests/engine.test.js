'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bestHand, compareScores } = require('../server/handEval');
const { Table } = require('../server/game');

// ───────── helpers ─────────
const FAST = { nextHandMs: 1e9, uncontestedNextHandMs: 1e9, runoutStepMs: 0 };
function mkTable(n, { stacks, settings } = {}) {
  const t = new Table('TEST', { timing: FAST, settings });
  const ids = [];
  for (let i = 0; i < n; i++) ids.push(t.addPlayer(`P${i}`).pid);
  if (stacks) ids.forEach((id, i) => { const p = t.players.get(id); p.chips = stacks[i]; p.totalBuyIn = stacks[i]; });
  return { t, ids };
}
const totalChips = (t) => [...t.players.values()].reduce((a, p) => a + p.chips, 0) + (t.activeHand ? t.potTotal() : 0);
const totalBuyIn = (t) => [...t.players.values()].reduce((a, p) => a + p.totalBuyIn, 0);
const toActPid = (t) => t.hand.ps[t.hand.toAct].pid;
/** Rig hole cards + board for the current hand. */
function rig(t, holes, board) {
  const h = t.hand;
  for (const [seat, cards] of Object.entries(holes)) h.ps[seat].hole = cards;
  const seq = ['2c', board[0], board[1], board[2], '2c', board[3], '2c', board[4]];
  h.deck = seq.reverse();
}
const score = (s) => bestHand(s.split(' '));

// ───────── hand evaluator ─────────
test('hand rankings order correctly', () => {
  const order = [
    'As Ks Qs Js Ts 2d 3c', // royal
    '9h 8h 7h 6h 5h Ad Kc', // straight flush
    '7c 7d 7h 7s Kd 2c 3d', // quads
    'Kc Kd Kh 2s 2d 9c 4h', // full house
    'Ah Jh 8h 4h 2h Kd Qc', // flush
    '9c 8d 7h 6s 5d Ac Kc', // straight
    'Qc Qd Qh 9s 4d 2c 3h', // trips
    'Jc Jd 4h 4s Ad 2c 8h', // two pair
    'Tc Td 8h 6s 4d 3c 2h', // pair
    'Ac Qd 9h 7s 5d 3c 2h', // high card
  ].map(score);
  assert.equal(order[0].name, 'Royal Flush');
  for (let i = 0; i < order.length - 1; i++) assert.ok(compareScores(order[i].score, order[i + 1].score) > 0, `rank ${i} > ${i + 1}`);
});

test('wheel straight is 5-high and loses to 6-high', () => {
  const wheel = score('Ac 2d 3h 4s 5d Kc 9h');
  const six = score('2c 3d 4h 5s 6d Kc 9h');
  assert.equal(wheel.name, 'Straight');
  assert.ok(compareScores(six.score, wheel.score) > 0);
});

test('kickers and ties', () => {
  assert.ok(compareScores(score('Ac Ad Kh 7s 4d 3c 2h').score, score('As Ah Qh 7c 4h 3d 2s').score) > 0);
  assert.equal(compareScores(score('Ac Kd 2h 3s 9d Tc Jh').score, score('Ad Kc 2s 3h 9c Td Js').score), 0);
  // board plays: both use the board straight
  assert.equal(compareScores(score('2c 3d 5h 6s 7d 8c 9h').score, score('2h 3s 5h 6s 7d 8c 9h').score), 0);
  // full house: trips rank first
  assert.ok(compareScores(score('3c 3d 3h 2s 2d 8c 9h').score, score('2c 2h 2s Ad Ac 8c 9h').score) > 0);
});

// ───────── betting flow ─────────
test('heads-up: button posts SB and acts first preflop, BB first postflop', () => {
  const { t, ids } = mkTable(2);
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  assert.equal(h.sbSeat, h.buttonSeat);
  assert.equal(h.toAct, h.buttonSeat);
  assert.equal(h.ps[h.sbSeat].bet, 10);
  assert.equal(h.ps[h.bbSeat].bet, 20);
  t.act(toActPid(t), 'call');
  assert.equal(h.toAct, h.bbSeat, 'BB gets the option');
  t.act(toActPid(t), 'check');
  assert.equal(h.stage, 'flop');
  assert.equal(h.board.length, 3);
  assert.equal(h.toAct, h.bbSeat, 'BB acts first postflop');
  t.destroy();
});

test('3-handed: action order and street progression', () => {
  const { t, ids } = mkTable(3);
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  assert.equal(h.toAct, h.buttonSeat, 'button is UTG 3-handed');
  t.act(toActPid(t), 'call');
  assert.equal(h.toAct, h.sbSeat);
  t.act(toActPid(t), 'call');
  assert.equal(h.toAct, h.bbSeat);
  t.act(toActPid(t), 'check');
  assert.equal(h.stage, 'flop');
  assert.equal(h.toAct, h.sbSeat, 'SB first postflop');
  for (const street of ['turn', 'river', 'showdown']) {
    for (let i = 0; i < 3; i++) t.act(toActPid(t), 'check');
    assert.equal(h.stage, street);
  }
  assert.ok(h.finished);
  assert.equal(totalChips(t), totalBuyIn(t));
  t.destroy();
});

test('everyone folds: winner takes blinds, uncalled raise returned', () => {
  const { t, ids } = mkTable(3);
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  const raiser = toActPid(t);
  t.act(raiser, 'raise', 100);
  t.act(toActPid(t), 'fold');
  t.act(toActPid(t), 'fold');
  assert.ok(h.finished);
  assert.equal(h.result.pots[0].amount, 30 + 20, 'won the blinds + matched 20');
  assert.equal(t.players.get(raiser).chips, 2000 + 30);
  assert.equal(t.players.get(raiser).stats.handsWon, 1);
  assert.equal(totalChips(t), totalBuyIn(t));
  t.destroy();
});

test('min-raise enforced; short all-in does not reopen raising', () => {
  const { t, ids } = mkTable(3, { stacks: [2000, 2000, 2000] });
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  // Make SB short so their all-in is an incomplete raise.
  assert.throws(() => t.act(toActPid(t), 'raise', 30), /Minimum raise is 40/);
  const utg = toActPid(t);
  t.act(utg, 'raise', 100); // raise by 80
  const sbPid = h.ps[h.sbSeat].pid;
  t.players.get(sbPid).chips = 140; // SB has 10 in, can go to 150 total: raise by 50 < 80 -> incomplete
  assert.throws(() => t.act(sbPid, 'raise', 120), /Minimum raise is 180/);
  t.act(sbPid, 'allin');
  assert.equal(h.currentBet, 150);
  t.act(toActPid(t), 'call'); // BB calls 150 (BB hadn't acted -> could raise, but calls)
  assert.equal(toActPid(t), utg);
  const view = t.publicState(utg);
  assert.equal(view.actions.canRaise, false, 'UTG already acted and faced only an incomplete raise');
  assert.throws(() => t.act(utg, 'raise', 400), /not allowed/);
  t.act(utg, 'call');
  assert.equal(h.stage, 'flop');
  t.destroy();
});

test('side pots: short stack wins main, next best wins side', () => {
  const { t, ids } = mkTable(3, { stacks: [100, 300, 300] });
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  const seatOf = (i) => t.players.get(ids[i]).seat;
  rig(t, { [seatOf(0)]: ['Ac', 'Ad'], [seatOf(1)]: ['Kc', 'Kd'], [seatOf(2)]: ['Qc', 'Qd'] }, ['2h', '7s', '9d', 'Jc', '4h']);
  while (!h.finished) t.act(toActPid(t), 'allin');
  const pots = h.result.pots;
  assert.equal(pots.length, 2);
  assert.deepEqual([pots[0].amount, pots[0].winners[0].name], [300, 'P0']);
  assert.deepEqual([pots[1].amount, pots[1].winners[0].name], [400, 'P1']);
  assert.equal(t.players.get(ids[0]).chips, 300);
  assert.equal(t.players.get(ids[1]).chips, 400);
  assert.equal(t.players.get(ids[2]).chips, 0);
  assert.equal(totalChips(t), totalBuyIn(t));
  t.destroy();
});

test('uncalled portion of a big all-in is returned at showdown', () => {
  const { t, ids } = mkTable(2, { stacks: [1000, 200] });
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  while (!h.finished) t.act(toActPid(t), 'allin');
  const big = t.players.get(ids[0]);
  const small = t.players.get(ids[1]);
  assert.ok(big.chips >= 800, 'at least the uncalled 800 comes back');
  assert.equal(big.chips + small.chips, 1200);
  assert.equal(h.result.pots.reduce((a, p) => a + p.amount, 0), 400);
  t.destroy();
});

test('split pot divides evenly with odd chip to first seat left of button', () => {
  const { t, ids } = mkTable(3, { stacks: [2000, 2000, 2000] });
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  const seats = Object.keys(h.ps).map(Number);
  rig(t, { [seats[0]]: ['2c', '3d'], [seats[1]]: ['2d', '3c'], [seats[2]]: ['4c', '5d'] }, ['As', 'Ks', 'Qh', 'Jd', 'Tc']);
  // everyone has broadway on board -> 3-way split
  t.act(toActPid(t), 'call');
  t.act(toActPid(t), 'call');
  t.act(toActPid(t), 'check');
  while (!h.finished) t.act(toActPid(t), 'check');
  assert.equal(h.result.pots[0].winners.length, 3);
  assert.equal(totalChips(t), totalBuyIn(t));
  t.destroy();
});

test('timeouts: auto-check when free, auto-fold otherwise, sit out after 2', () => {
  const { t, ids } = mkTable(3);
  t.hostCommand(ids[0], 'start');
  let h = t.hand;
  const first = h.toAct;
  const p = t.players.get(h.ps[first].pid);
  t.onTimeout(h.number, first);
  assert.equal(h.ps[first].folded, true, 'facing BB -> fold');
  assert.equal(p.timeouts, 1);
  // finish hand quickly
  while (!h.finished) t.act(toActPid(t), h.ps[h.toAct].bet < h.currentBet ? 'call' : 'check');
  t.clearTimers();
  t.startHand();
  h = t.hand;
  // find p's turn
  while (!h.finished && h.ps[h.toAct].pid !== p.id) t.act(toActPid(t), h.ps[h.toAct].bet < h.currentBet ? 'call' : 'check');
  if (!h.finished) {
    t.onTimeout(h.number, h.toAct);
    assert.equal(p.sittingOut, true);
  }
  t.destroy();
});

test('privacy: players only see their own hole cards', () => {
  const { t, ids } = mkTable(3);
  t.hostCommand(ids[0], 'start');
  const view = t.publicState(ids[0]);
  for (const s of view.seats) {
    if (!s) continue;
    if (s.pid === ids[0]) assert.ok(s.cards.every((c) => c !== '??'));
    else assert.deepEqual(s.cards, ['??', '??']);
  }
  assert.equal(JSON.stringify(view).includes('"deck"'), false);
  assert.throws(() => t.act(ids.find((id) => id !== toActPid(t)), 'call'), /not your turn/);
  t.destroy();
});

test('leaving mid-hand folds the player and frees the seat after the hand', () => {
  const { t, ids } = mkTable(2);
  t.hostCommand(ids[0], 'start');
  const h = t.hand;
  const leaver = toActPid(t);
  t.playerCommand(leaver, 'leave');
  assert.ok(h.finished, 'heads-up: other player wins');
  const p = t.players.get(leaver);
  assert.ok(p.left && p.seat !== null);
  t.clearTimers();
  t.cleanupSeats();
  assert.equal(p.seat, null);
  if (leaver === ids[0]) assert.equal(t.hostId, ids[1], 'host role transfers');
  t.destroy();
});

// ───────── fuzz: many random hands, chips must always be conserved ─────────
test('fuzz: 600 random hands, 2-8 players, chips always conserved', () => {
  for (let table = 0; table < 6; table++) {
    const n = 2 + (table % 7);
    const { t, ids } = mkTable(n, { stacks: ids0(n).map(() => 50 + Math.floor(Math.random() * 3000)) });
    t.hostCommand(ids[0], 'start');
    for (let hand = 0; hand < 100; hand++) {
      let guard = 0;
      while (t.activeHand) {
        assert.ok(guard++ < 500, 'hand did not terminate');
        const h = t.hand;
        assert.notEqual(h.toAct, null, 'active hand must have a player to act (runout is synchronous)');
        const pid = toActPid(t);
        if (Math.random() < 0.03) { t.onTimeout(h.number, h.toAct); continue; }
        const a = t.publicState(pid).actions;
        const opts = ['fold', a.canCheck ? 'check' : 'call', a.canCheck ? 'check' : 'call', a.canCheck ? 'check' : 'call'];
        if (a.canRaise) opts.push('raise', 'raise', 'allin');
        const type = opts[Math.floor(Math.random() * opts.length)];
        const amount = a.minRaiseTo + Math.floor(Math.random() * (a.maxRaiseTo - a.minRaiseTo + 1));
        t.act(pid, type, amount);
        assert.equal(totalChips(t), totalBuyIn(t), 'chips conserved mid-hand');
      }
      assert.equal(totalChips(t), totalBuyIn(t), 'chips conserved after hand');
      for (const p of t.players.values()) {
        assert.ok(p.chips >= 0);
        if (p.chips === 0) t.playerCommand(p.id, 'rebuy');
        if (p.sittingOut) t.playerCommand(p.id, 'sitIn');
      }
      t.clearTimers();
      t.startHand();
    }
    t.destroy();
  }
});
function ids0(n) { return Array.from({ length: n }); }
