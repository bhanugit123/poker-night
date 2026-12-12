'use strict';
/**
 * Table = one private room. The server is the single source of truth ("the dealer"):
 * it shuffles, deals, enforces turn order & bet rules, runs the shot clock,
 * splits pots (incl. side pots) and keeps session stats.
 */
const crypto = require('crypto');
const { newDeck, cardText } = require('./deck');
const { bestHand, compareScores } = require('./handEval');

const MAX_SEATS = 8;
const MAX_MEMBERS = 16; // 8 seated + spectators
const DEFAULT_SETTINGS = Object.freeze({ smallBlind: 10, bigBlind: 20, startingStack: 2000, turnSeconds: 30 });
const DEFAULT_TIMING = Object.freeze({ nextHandMs: 6000, uncontestedNextHandMs: 3000, runoutStepMs: 1300 });
const LOG_LIMIT = 150;
const HISTORY_LIMIT = 50;
const CHAT_LIMIT = 100;
const MAX_TIMEOUTS = 2; // consecutive timeouts before auto sit-out

const rid = (bytes) => crypto.randomBytes(bytes).toString('hex');
const cards = (arr) => arr.map(cardText).join(' ');

class GameError extends Error {}

class Table {
  constructor(id, { onChange, onHandEnd, settings, timing } = {}) {
    this.id = id;
    this.onChange = onChange || (() => {});
    this.onHandEnd = onHandEnd || (() => {});
    this.settings = { ...DEFAULT_SETTINGS };
    if (settings) this.applySettings(settings);
    this.timing = { ...DEFAULT_TIMING, ...(timing || {}) };
    this.players = new Map(); // pid -> player
    this.tokens = new Map(); // secret token -> pid (for reconnects)
    this.seats = new Array(MAX_SEATS).fill(null); // seat -> pid
    this.hostId = null;
    this.running = false;
    this.button = -1;
    this.handNumber = 0;
    this.hand = null;
    this.timers = { turn: null, next: null, runout: null };
    this.log = [];
    this.history = [];
    this.archive = []; // every hand of the night, persisted to disk
    this.chat = [];
    this.createdAt = Date.now();
    this.sessionKey = `${new Date().toISOString().slice(0, 10)}_${id}`;
    this.lastActivity = Date.now();
  }

  // ───────────────────────── helpers ─────────────────────────
  emit() {
    this.lastActivity = Date.now();
    this.onChange();
  }
  addLog(text, kind = 'dealer') {
    this.log.push({ t: Date.now(), text, kind });
    if (this.log.length > LOG_LIMIT) this.log.shift();
  }
  name(pid) {
    const p = this.players.get(pid);
    return p ? p.name : '?';
  }
  nextSeat(from, pred) {
    for (let i = 1; i <= MAX_SEATS; i++) {
      const s = (((from + i) % MAX_SEATS) + MAX_SEATS) % MAX_SEATS;
      if (pred(s)) return s;
    }
    return -1;
  }
  pidForToken(token) {
    return (token && this.tokens.get(String(token))) || null;
  }
  get activeHand() {
    return this.hand && !this.hand.finished ? this.hand : null;
  }
  liveSeats() {
    const h = this.hand;
    return Object.keys(h.ps).map(Number).filter((s) => !h.ps[s].folded);
  }
  potTotal() {
    const h = this.hand;
    if (!h) return 0;
    return Object.values(h.ps).reduce((a, p) => a + p.total, 0);
  }
  clearTurnTimer() {
    clearTimeout(this.timers.turn);
    this.timers.turn = null;
  }
  clearTimers() {
    for (const k of Object.keys(this.timers)) {
      clearTimeout(this.timers[k]);
      this.timers[k] = null;
    }
  }
  destroy() {
    this.clearTimers();
  }
  uniqueName(raw) {
    const base = String(raw || 'Player').trim().slice(0, 16) || 'Player';
    const taken = new Set([...this.players.values()].filter((p) => !p.left).map((p) => p.name.toLowerCase()));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base.slice(0, 13)}${i}`;
    return name;
  }
  eligibleSeats() {
    const out = [];
    this.seats.forEach((pid, s) => {
      if (!pid) return;
      const p = this.players.get(pid);
      if (p.chips > 0 && !p.sittingOut && !p.leaving && !p.left) out.push(s);
    });
    return out;
  }

  // ───────────────────────── membership ─────────────────────────
  addPlayer(rawName) {
    if ([...this.players.values()].filter((p) => !p.left).length >= MAX_MEMBERS) throw new GameError('Room is full');
    const name = this.uniqueName(rawName);
    const pid = rid(6);
    const token = rid(16);
    const p = {
      id: pid, name, chips: 0, seat: null, connected: true, sittingOut: false, leaving: false, left: false,
      timeouts: 0, buyIns: 0, totalBuyIn: 0, joinedAt: Date.now(),
      stats: { handsPlayed: 0, handsWon: 0, potsWon: 0, chipsWon: 0, biggestPot: 0, showdownsWon: 0, folds: 0, allIns: 0, vpip: 0 },
    };
    this.players.set(pid, p);
    this.tokens.set(token, pid);
    if (!this.hostId) this.hostId = pid;
    const free = this.seats.indexOf(null);
    if (free !== -1) this.seatPlayer(p, free);
    this.addLog(p.seat === null ? `${name} joined as a spectator (table is full).` : `${name} joined and sat in seat ${free + 1}.`);
    this.maybeStart();
    return { pid, token };
  }

  rejoin(pid) {
    const p = this.players.get(pid);
    if (!p) throw new GameError('Unknown player');
    p.connected = true;
    if (p.left) {
      p.left = false;
      p.leaving = false;
      if (p.seat === null) {
        const free = this.seats.indexOf(null);
        if (free !== -1) this.seatPlayer(p, free);
      }
      this.addLog(`${p.name} rejoined the table.`);
    } else if (p.leaving) {
      p.leaving = false;
    }
    if (!this.hostId) this.hostId = pid;
    this.maybeStart();
  }

  setConnected(pid, connected) {
    const p = this.players.get(pid);
    if (!p || p.left || p.connected === connected) return;
    p.connected = connected;
    this.addLog(`${p.name} ${connected ? 'reconnected' : 'disconnected'}.`, 'system');
    this.emit();
  }

  seatPlayer(p, seat) {
    this.seats[seat] = p.id;
    p.seat = seat;
    p.leaving = false;
    if (p.buyIns === 0) this.buyIn(p);
  }
  freeSeat(p) {
    if (p.seat !== null && this.seats[p.seat] === p.id) this.seats[p.seat] = null;
    p.seat = null;
    p.leaving = false;
  }
  buyIn(p) {
    p.chips += this.settings.startingStack;
    p.buyIns++;
    p.totalBuyIn += this.settings.startingStack;
  }

  removePlayer(pid, reason = 'left the table') {
    const p = this.players.get(pid);
    if (!p || p.left) return;
    const h = this.activeHand;
    const hp = h && p.seat !== null && h.ps[p.seat] && h.ps[p.seat].pid === pid ? h.ps[p.seat] : null;
    p.left = true;
    p.connected = false;
    this.addLog(`${p.name} ${reason}.`);
    if (hp) {
      p.leaving = true; // seat is freed when the hand ends
      if (!hp.folded) {
        hp.folded = true;
        hp.lastAction = 'Fold';
        if (h.toAct === p.seat) {
          this.clearTurnTimer();
          this.advance(p.seat);
        } else if (this.liveSeats().length === 1) {
          this.winUncontested();
        }
      }
    } else {
      this.freeSeat(p);
      this.autoSeatSpectators();
    }
    if (this.hostId === pid) {
      const members = [...this.players.values()].filter((x) => !x.left);
      const next = members.find((x) => x.connected) || members[0];
      this.hostId = next ? next.id : null;
      if (next) this.addLog(`${next.name} is now the host.`, 'system');
    }
  }

  autoSeatSpectators() {
    for (const p of this.players.values()) {
      if (p.left || p.seat !== null) continue;
      const free = this.seats.indexOf(null);
      if (free === -1) return;
      this.seatPlayer(p, free);
      this.addLog(`${p.name} takes seat ${free + 1}.`);
    }
  }

  // ───────────────────────── commands ─────────────────────────
  playerCommand(pid, cmd, { seat } = {}) {
    const p = this.players.get(pid);
    if (!p || p.left) throw new GameError('You are not at this table');
    const h = this.activeHand;
    const inLiveHand = h && p.seat !== null && h.ps[p.seat] && h.ps[p.seat].pid === pid && !h.ps[p.seat].folded;
    switch (cmd) {
      case 'sit': {
        if (p.seat !== null) throw new GameError('You are already seated');
        const s = Number(seat);
        if (!Number.isInteger(s) || s < 0 || s >= MAX_SEATS || this.seats[s]) throw new GameError('That seat is not available');
        this.seatPlayer(p, s);
        this.addLog(`${p.name} sits in seat ${s + 1}.`);
        break;
      }
      case 'sitOut':
        p.sittingOut = true;
        this.addLog(`${p.name} will sit out${inLiveHand ? ' after this hand' : ''}.`, 'system');
        break;
      case 'sitIn':
        p.sittingOut = false;
        p.timeouts = 0;
        this.addLog(`${p.name} is back in.`, 'system');
        break;
      case 'rebuy':
        if (p.seat === null) throw new GameError('Take a seat first');
        if (p.chips > 0) throw new GameError('You can only rebuy when you are out of chips');
        if (inLiveHand) throw new GameError('Wait for the hand to finish');
        this.buyIn(p);
        p.sittingOut = false;
        this.addLog(`${p.name} rebuys for ${this.settings.startingStack} (buy-in #${p.buyIns}).`);
        break;
      case 'leave':
        this.removePlayer(pid);
        break;
      default:
        throw new GameError('Unknown command');
    }
    this.maybeStart();
    this.emit();
  }

  hostCommand(pid, cmd, { settings, target } = {}) {
    if (pid !== this.hostId) throw new GameError('Only the host can do that');
    switch (cmd) {
      case 'start':
        if (this.running) throw new GameError('Game is already running');
        this.running = true;
        this.addLog('The host started the game. Shuffle up and deal!');
        if (this.eligibleSeats().length < 2) this.addLog('Waiting for at least 2 players with chips…', 'system');
        break;
      case 'pause':
        if (!this.running) throw new GameError('Game is not running');
        this.running = false;
        this.addLog(this.activeHand ? 'Game will pause after this hand.' : 'Game paused.');
        if (!this.activeHand) {
          clearTimeout(this.timers.next);
          this.timers.next = null;
        }
        break;
      case 'settings': {
        this.applySettings(settings || {});
        const s = this.settings;
        this.addLog(`Settings updated: blinds ${s.smallBlind}/${s.bigBlind}, buy-in ${s.startingStack}, ${s.turnSeconds}s per turn${this.activeHand ? ' (from next hand)' : ''}.`);
        break;
      }
      case 'kick':
        if (target === pid) throw new GameError('You cannot kick yourself');
        if (!this.players.has(target)) throw new GameError('Unknown player');
        this.removePlayer(target, 'was removed by the host');
        break;
      case 'transfer': {
        const t = this.players.get(target);
        if (!t || t.left) throw new GameError('Unknown player');
        this.hostId = target;
        this.addLog(`${t.name} is now the host.`, 'system');
        break;
      }
      default:
        throw new GameError('Unknown command');
    }
    this.maybeStart();
    this.emit();
  }

  applySettings(s) {
    const cur = this.settings;
    const num = (v, label, min, max, def) => {
      if (v === undefined || v === null || v === '') return def;
      const x = Math.floor(Number(v));
      if (!Number.isFinite(x) || x < min || x > max) throw new GameError(`${label} must be between ${min} and ${max}`);
      return x;
    };
    const smallBlind = num(s.smallBlind, 'Small blind', 1, 1e6, cur.smallBlind);
    const bigBlind = num(s.bigBlind, 'Big blind', 2, 2e6, cur.bigBlind);
    const startingStack = num(s.startingStack, 'Buy-in', 20, 1e8, cur.startingStack);
    const turnSeconds = num(s.turnSeconds, 'Turn timer', 10, 300, cur.turnSeconds);
    if (bigBlind < smallBlind) throw new GameError('Big blind must be at least the small blind');
    if (startingStack < bigBlind * 10) throw new GameError('Buy-in must be at least 10 big blinds');
    this.settings = { smallBlind, bigBlind, startingStack, turnSeconds };
  }

  addChat(pid, text) {
    const p = this.players.get(pid);
    if (!p || p.left) throw new GameError('You are not at this table');
    const clean = String(text || '').trim().slice(0, 200);
    if (!clean) return;
    this.chat.push({ t: Date.now(), pid, name: p.name, text: clean });
    if (this.chat.length > CHAT_LIMIT) this.chat.shift();
    this.emit();
  }

  // ───────────────────────── hand lifecycle ─────────────────────────
  maybeStart() {
    if (this.running && !this.activeHand && !this.timers.next && this.eligibleSeats().length >= 2) this.startHand();
  }

  cleanupSeats() {
    for (const p of this.players.values()) if (p.leaving) this.freeSeat(p);
    this.autoSeatSpectators();
  }

  startHand() {
    this.clearTimers();
    this.cleanupSeats();
    if (!this.running) {
      if (this.hand && this.hand.finished) this.addLog('Game paused.', 'system');
      this.emit();
      return;
    }
    const seats = this.eligibleSeats();
    if (seats.length < 2) {
      this.addLog('Waiting for at least 2 players with chips…', 'system');
      this.emit();
      return;
    }
    const { smallBlind: sb, bigBlind: bb } = this.settings;
    const inSet = new Set(seats);
    this.handNumber++;
    this.button = this.nextSeat(this.button, (s) => inSet.has(s));
    const h = {
      number: this.handNumber, sb, bb, deck: newDeck(), board: [], stage: 'preflop', ps: {},
      currentBet: 0, minRaise: bb, toAct: null, deadline: null, finished: false, result: null,
      shown: {}, buttonSeat: this.button, startedAt: Date.now(),
    };
    for (const s of seats) {
      const pid = this.seats[s];
      h.ps[s] = { pid, hole: [], bet: 0, total: 0, folded: false, allIn: false, acted: false, lastAction: null, vpip: false };
      this.players.get(pid).stats.handsPlayed++;
    }
    this.hand = h;
    const inHand = (s) => !!h.ps[s];
    const headsUp = seats.length === 2;
    h.sbSeat = headsUp ? this.button : this.nextSeat(this.button, inHand); // heads-up: button posts SB
    h.bbSeat = this.nextSeat(h.sbSeat, inHand);

    this.addLog(`Hand #${h.number}. ${this.name(this.seats[this.button])} has the button. Blinds ${sb}/${bb}.`);
    this.post(h.sbSeat, sb, 'SB');
    this.post(h.bbSeat, bb, 'BB');
    h.currentBet = bb;

    for (let round = 0; round < 2; round++) {
      let s = this.button;
      for (let i = 0; i < seats.length; i++) {
        s = this.nextSeat(s, inHand);
        h.ps[s].hole.push(h.deck.pop());
      }
    }
    this.addLog('Cards are in the air. Two to each player.');
    this.advance(h.bbSeat);
    this.emit();
  }

  post(seat, amount, label) {
    const h = this.hand;
    const p = this.players.get(h.ps[seat].pid);
    const a = Math.min(amount, p.chips);
    this.put(seat, a);
    h.ps[seat].lastAction = `${label} ${a}`;
    this.addLog(`${p.name} posts ${label === 'SB' ? 'small' : 'big'} blind ${a}${h.ps[seat].allIn ? ' and is all-in' : ''}.`, 'action');
  }

  put(seat, amount) {
    const hp = this.hand.ps[seat];
    const p = this.players.get(hp.pid);
    p.chips -= amount;
    hp.bet += amount;
    hp.total += amount;
    if (p.chips === 0 && !hp.allIn) {
      hp.allIn = true;
      p.stats.allIns++;
    }
  }

  /** Decide what happens after an action: next player, next street, run-out or win. */
  advance(fromSeat) {
    const h = this.hand;
    const live = this.liveSeats();
    if (live.length === 1) return this.winUncontested();
    const active = live.filter((s) => !h.ps[s].allIn);
    const needsAction = (s) => !h.ps[s].acted || h.ps[s].bet < h.currentBet;
    if (active.length === 0 || (active.length === 1 && h.ps[active[0]].bet >= h.currentBet)) return this.runOut();
    if (!active.some(needsAction)) return this.nextStreet();
    const next = this.nextSeat(fromSeat, (s) => h.ps[s] && !h.ps[s].folded && !h.ps[s].allIn && needsAction(s));
    this.setTurn(next);
  }

  collectBets() {
    const h = this.hand;
    for (const hp of Object.values(h.ps)) {
      hp.bet = 0;
      hp.acted = false;
      if (!hp.folded && !hp.allIn) hp.lastAction = null;
    }
    h.currentBet = 0;
    h.minRaise = h.bb;
  }

  dealStreet() {
    const h = this.hand;
    h.deck.pop(); // burn
    if (h.stage === 'preflop') {
      h.board.push(h.deck.pop(), h.deck.pop(), h.deck.pop());
      h.stage = 'flop';
      this.addLog(`Flop: ${cards(h.board)}`);
    } else if (h.stage === 'flop') {
      h.board.push(h.deck.pop());
      h.stage = 'turn';
      this.addLog(`Turn: ${cards(h.board)}`);
    } else if (h.stage === 'turn') {
      h.board.push(h.deck.pop());
      h.stage = 'river';
      this.addLog(`River: ${cards(h.board)}`);
    }
  }

  nextStreet() {
    const h = this.hand;
    this.collectBets();
    if (h.stage === 'river') return this.showdown();
    this.dealStreet();
    const active = this.liveSeats().filter((s) => !h.ps[s].allIn);
    if (active.length <= 1) return this.runOut();
    this.setTurn(this.nextSeat(h.buttonSeat, (s) => h.ps[s] && !h.ps[s].folded && !h.ps[s].allIn));
  }

  /** No more betting possible: flip cards and deal out the board with a little drama. */
  runOut() {
    const h = this.hand;
    this.clearTurnTimer();
    h.toAct = null;
    h.deadline = null;
    this.collectBets();
    if (h.stage !== 'river') {
      this.addLog('All-in! Cards on their backs.');
      for (const s of this.liveSeats()) h.shown[s] = true;
    }
    const step = () => {
      this.timers.runout = null;
      if (h !== this.hand || h.finished) return;
      if (h.stage === 'river') return this.showdown();
      this.dealStreet();
      if (this.timing.runoutStepMs > 0) {
        this.emit();
        this.timers.runout = setTimeout(step, this.timing.runoutStepMs);
      } else step();
    };
    if (this.timing.runoutStepMs > 0) this.timers.runout = setTimeout(step, this.timing.runoutStepMs);
    else step();
  }

  setTurn(seat) {
    const h = this.hand;
    const ms = this.settings.turnSeconds * 1000;
    h.toAct = seat;
    h.deadline = Date.now() + ms;
    this.clearTurnTimer();
    const num = h.number;
    this.timers.turn = setTimeout(() => this.onTimeout(num, seat), ms);
  }

  onTimeout(handNumber, seat) {
    const h = this.hand;
    if (!h || h.finished || h.number !== handNumber || h.toAct !== seat) return;
    const hp = h.ps[seat];
    const p = this.players.get(hp.pid);
    p.timeouts++;
    this.addLog(`${p.name} ran out of time.`, 'system');
    this.applyAction(seat, hp.bet >= h.currentBet ? 'check' : 'fold');
    if (p.timeouts >= MAX_TIMEOUTS && !p.sittingOut) {
      p.sittingOut = true;
      this.addLog(`${p.name} timed out ${MAX_TIMEOUTS}x in a row and is now sitting out.`, 'system');
    }
    this.emit();
  }

  /** Player-initiated action. Validates it's their turn. */
  act(pid, type, amount) {
    const h = this.activeHand;
    if (!h || h.toAct === null) throw new GameError('No action expected right now');
    const hp = h.ps[h.toAct];
    if (hp.pid !== pid) throw new GameError('It is not your turn');
    this.applyAction(h.toAct, String(type), amount);
    this.players.get(pid).timeouts = 0;
    this.emit();
  }

  applyAction(seat, type, amount) {
    const h = this.hand;
    const hp = h.ps[seat];
    const p = this.players.get(hp.pid);
    const owe = Math.max(0, h.currentBet - hp.bet);
    const maxTo = hp.bet + p.chips;
    // A player who already acted can't re-raise unless a *full* raise reopened the betting.
    const canRaise = !hp.acted && maxTo > h.currentBet;
    const markVpip = () => {
      if (h.stage === 'preflop' && !hp.vpip) {
        hp.vpip = true;
        p.stats.vpip++;
      }
    };
    if (type === 'allin') {
      if (canRaise) { type = 'raise'; amount = maxTo; } else type = owe > 0 ? 'call' : 'check';
    }
    if (type === 'call' && owe === 0) type = 'check';

    switch (type) {
      case 'fold':
        hp.folded = true;
        hp.lastAction = 'Fold';
        p.stats.folds++;
        this.addLog(`${p.name} folds.`, 'action');
        break;
      case 'check':
        if (owe > 0) throw new GameError(`You need to call ${owe} or fold`);
        hp.lastAction = 'Check';
        this.addLog(`${p.name} checks.`, 'action');
        break;
      case 'call': {
        const a = Math.min(owe, p.chips);
        this.put(seat, a);
        markVpip();
        hp.lastAction = hp.allIn ? `All-in ${hp.bet}` : `Call ${a}`;
        this.addLog(`${p.name} calls ${a}${hp.allIn ? ' and is all-in' : ''}.`, 'action');
        break;
      }
      case 'raise': {
        if (!canRaise) throw new GameError('Raising is not allowed right now');
        let to = Math.floor(Number(amount));
        if (!Number.isFinite(to)) throw new GameError('Invalid amount');
        to = Math.min(to, maxTo);
        const minTo = h.currentBet + h.minRaise;
        if (to < minTo && to < maxTo) throw new GameError(`Minimum ${h.currentBet === 0 ? 'bet' : 'raise'} is ${minTo}`);
        if (to <= h.currentBet) throw new GameError('Raise must be larger than the current bet');
        const isBet = h.currentBet === 0;
        const raiseBy = to - h.currentBet;
        this.put(seat, to - hp.bet);
        if (raiseBy >= h.minRaise) {
          h.minRaise = raiseBy;
          for (const s of Object.keys(h.ps)) if (Number(s) !== seat) h.ps[s].acted = false; // reopen action
        }
        h.currentBet = to;
        markVpip();
        hp.lastAction = hp.allIn ? `All-in ${to}` : isBet ? `Bet ${to}` : `Raise to ${to}`;
        this.addLog(`${p.name} ${isBet ? 'bets' : 'raises to'} ${to}${hp.allIn ? ' (all-in)' : ''}.`, 'action');
        break;
      }
      default:
        throw new GameError('Unknown action');
    }
    hp.acted = true;
    this.clearTurnTimer();
    this.advance(seat);
  }

  /** Layered pots from total contributions. A layer with a single contributor is an uncalled bet. */
  computePots() {
    const h = this.hand;
    const entries = Object.entries(h.ps).map(([s, p]) => ({ s: Number(s), total: p.total, folded: p.folded }));
    const levels = [...new Set(entries.filter((e) => e.total > 0).map((e) => e.total))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const lvl of levels) {
      let amount = 0;
      let contributors = 0;
      for (const e of entries) {
        const part = Math.max(0, Math.min(e.total, lvl) - prev);
        if (part > 0) contributors++;
        amount += part;
      }
      const eligible = entries.filter((e) => !e.folded && e.total >= lvl).map((e) => e.s);
      const last = pots[pots.length - 1];
      const same = last && last.eligible.length === eligible.length && last.eligible.every((x, i) => x === eligible[i]);
      if (eligible.length === 0 && last) last.amount += amount; // dead money
      else if (same && !(contributors === 1) && !last.returned) last.amount += amount;
      else pots.push({ amount, eligible, returned: contributors === 1 && eligible.length === 1 });
      prev = lvl;
    }
    return pots;
  }

  creditWin(seat, amount, { showdown }) {
    const p = this.players.get(this.hand.ps[seat].pid);
    p.chips += amount;
    p.stats.handsWon++;
    p.stats.chipsWon += amount;
    p.stats.biggestPot = Math.max(p.stats.biggestPot, amount);
    if (showdown) p.stats.showdownsWon++;
  }

  winUncontested() {
    const h = this.hand;
    this.clearTurnTimer();
    clearTimeout(this.timers.runout);
    this.timers.runout = null;
    h.toAct = null;
    h.deadline = null;
    const [seat] = this.liveSeats();
    const hp = h.ps[seat];
    const p = this.players.get(hp.pid);
    const otherMax = Math.max(0, ...Object.entries(h.ps).filter(([s]) => Number(s) !== seat).map(([, x]) => x.total));
    const uncalled = Math.max(0, hp.total - otherMax);
    const pot = this.potTotal() - uncalled;
    if (uncalled) {
      p.chips += uncalled;
      this.addLog(`Uncalled ${uncalled} returned to ${p.name}.`);
    }
    this.creditWin(seat, pot, { showdown: false });
    p.stats.potsWon++;
    for (const x of Object.values(h.ps)) x.bet = 0;
    h.result = { uncontested: true, pots: [{ name: 'Pot', amount: pot, winners: [{ seat, pid: p.id, name: p.name, amount: pot, hand: null }] }], hands: [] };
    this.addLog(`${p.name} wins ${pot}. Everyone else folded.`);
    this.finishHand(this.timing.uncontestedNextHandMs);
  }

  showdown() {
    const h = this.hand;
    this.clearTurnTimer();
    h.toAct = null;
    h.deadline = null;
    h.stage = 'showdown';
    for (const x of Object.values(h.ps)) x.bet = 0;
    const live = this.liveSeats();
    const evals = {};
    for (const s of live) {
      evals[s] = bestHand([...h.ps[s].hole, ...h.board]);
      h.shown[s] = true;
    }
    // Odd chips go to the first winner left of the button.
    const order = [];
    for (let i = 1, s; i <= MAX_SEATS; i++) {
      s = (h.buttonSeat + i) % MAX_SEATS;
      if (h.ps[s]) order.push(s);
    }
    const won = {};
    const resultPots = [];
    let potIdx = 0;
    for (const pot of this.computePots()) {
      if (pot.returned) {
        const s = pot.eligible[0];
        this.players.get(h.ps[s].pid).chips += pot.amount;
        this.addLog(`Uncalled ${pot.amount} returned to ${this.name(h.ps[s].pid)}.`);
        continue;
      }
      const elig = pot.eligible.length ? pot.eligible : live;
      let best = null;
      let winners = [];
      for (const s of elig) {
        const c = best ? compareScores(evals[s].score, best) : 1;
        if (c > 0) { best = evals[s].score; winners = [s]; } else if (c === 0) winners.push(s);
      }
      winners.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      const share = Math.floor(pot.amount / winners.length);
      let rem = pot.amount - share * winners.length;
      const potName = potIdx === 0 ? 'Main pot' : `Side pot ${potIdx}`;
      potIdx++;
      const w = winners.map((s) => {
        const amt = share + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        won[s] = (won[s] || 0) + amt;
        this.players.get(h.ps[s].pid).stats.potsWon++;
        return { seat: s, pid: h.ps[s].pid, name: this.name(h.ps[s].pid), amount: amt, hand: evals[s].name };
      });
      resultPots.push({ name: potName, amount: pot.amount, winners: w });
      const who = w.map((x) => x.name).join(' & ');
      this.addLog(`${who} ${w.length > 1 ? 'split' : 'wins'} the ${potName.toLowerCase()} (${pot.amount}) with ${w[0].hand}.`);
    }
    for (const [s, amt] of Object.entries(won)) this.creditWin(Number(s), amt, { showdown: true });
    h.result = {
      uncontested: false,
      pots: resultPots,
      hands: live.map((s) => ({ seat: s, name: this.name(h.ps[s].pid), hole: h.ps[s].hole, hand: evals[s].name, best: evals[s].cards })),
    };
    this.finishHand(this.timing.nextHandMs);
  }

  finishHand(delayMs) {
    const h = this.hand;
    h.finished = true;
    h.toAct = null;
    h.deadline = null;
    const winners = {};
    for (const pot of h.result.pots) for (const w of pot.winners) winners[w.name] = (winners[w.name] || 0) + w.amount;
    const entry = {
      number: h.number,
      at: Date.now(),
      board: [...h.board],
      pot: h.result.pots.reduce((a, x) => a + x.amount, 0),
      winners: Object.entries(winners).map(([name, amount]) => ({ name, amount })),
      hands: h.result.hands.map((x) => ({ name: x.name, hole: x.hole, hand: x.hand })),
      players: Object.values(h.ps).map((x) => this.name(x.pid)),
    };
    this.history.unshift(entry);
    if (this.history.length > HISTORY_LIMIT) this.history.pop();
    this.archive.push(entry);
    if (this.archive.length > 5000) this.archive.shift();
    for (const p of this.players.values()) {
      if (p.seat !== null && p.chips === 0 && !p.left) this.addLog(`${p.name} is out of chips. Rebuy to keep playing.`, 'system');
    }
    clearTimeout(this.timers.next);
    this.timers.next = setTimeout(() => {
      this.timers.next = null;
      this.startHand();
    }, delayMs);
    try { this.onHandEnd(); } catch (e) { console.error('onHandEnd failed:', e); }
    this.emit();
  }

  leaderboard() {
    const h = this.hand;
    return [...this.players.values()].map((p) => {
      const committed = this.activeHand && p.seat !== null && h.ps[p.seat] && h.ps[p.seat].pid === p.id ? h.ps[p.seat].total : 0;
      return {
        pid: p.id, name: p.name, chips: p.chips, seat: p.seat, connected: p.connected, left: p.left,
        sittingOut: p.sittingOut, buyIns: p.buyIns, totalBuyIn: p.totalBuyIn,
        net: p.chips + committed - p.totalBuyIn, stats: { ...p.stats },
      };
    }).sort((a, b) => b.net - a.net);
  }

  /** What gets written to disk: results of the night, no secrets, no hidden cards. */
  sessionSnapshot() {
    return {
      key: this.sessionKey,
      roomId: this.id,
      startedAt: this.createdAt,
      updatedAt: Date.now(),
      settings: { ...this.settings },
      hands: this.handNumber,
      players: this.leaderboard().map(({ pid, seat, connected, sittingOut, ...rest }) => rest),
      history: this.archive,
    };
  }

  // ───────────────────────── views ─────────────────────────
  /** Personalised snapshot: never leaks other players' hole cards. */
  publicState(viewer) {
    const h = this.hand;
    const me = this.players.get(viewer);
    const seats = this.seats.map((pid, s) => {
      if (!pid) return null;
      const p = this.players.get(pid);
      const hp = h && h.ps[s] && h.ps[s].pid === pid ? h.ps[s] : null;
      let cards = null;
      if (hp) {
        if (pid === viewer || h.shown[s]) cards = hp.hole;
        else if (!hp.folded) cards = ['??', '??'];
      }
      const shownHand = h && h.result && h.result.hands.find((x) => x.seat === s);
      return {
        seat: s, pid, name: p.name, chips: p.chips, connected: p.connected, sittingOut: p.sittingOut,
        leaving: p.leaving, isHost: pid === this.hostId, inHand: !!hp, folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false, bet: hp ? hp.bet : 0, lastAction: hp ? hp.lastAction : null, cards,
        handName: shownHand ? shownHand.hand : null,
      };
    });

    let actions = null;
    if (h && !h.finished && h.toAct !== null && h.ps[h.toAct].pid === viewer) {
      const hp = h.ps[h.toAct];
      const owe = Math.max(0, h.currentBet - hp.bet);
      const maxTo = hp.bet + me.chips;
      actions = {
        toCall: Math.min(owe, me.chips),
        canCheck: owe === 0,
        canRaise: !hp.acted && maxTo > h.currentBet,
        minRaiseTo: Math.min(h.currentBet + h.minRaise, maxTo),
        maxRaiseTo: maxTo,
        isBet: h.currentBet === 0,
        currentBet: h.currentBet,
        myBet: hp.bet,
      };
    }

    const leaderboard = this.leaderboard();

    const collected = h ? this.potTotal() - Object.values(h.ps).reduce((a, x) => a + x.bet, 0) : 0;
    return {
      serverTime: Date.now(),
      roomId: this.id,
      you: viewer,
      hostId: this.hostId,
      isHost: viewer === this.hostId,
      me: me ? { pid: me.id, name: me.name, seat: me.seat, chips: me.chips, sittingOut: me.sittingOut, left: me.left } : null,
      settings: this.settings,
      running: this.running,
      handNumber: this.handNumber,
      maxSeats: MAX_SEATS,
      seats,
      hand: h ? {
        number: h.number, stage: h.stage, board: h.board, pot: collected, totalPot: this.potTotal(),
        currentBet: h.currentBet, toAct: h.toAct, deadline: h.deadline, turnMs: this.settings.turnSeconds * 1000,
        button: h.buttonSeat, sbSeat: h.sbSeat, bbSeat: h.bbSeat, finished: h.finished, result: h.result,
      } : null,
      actions,
      leaderboard,
      log: this.log.slice(-60),
      chat: this.chat.slice(-50),
      history: this.history.slice(0, 25),
    };
  }
}

module.exports = { Table, GameError, MAX_SEATS, DEFAULT_SETTINGS };
