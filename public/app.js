/* Poker Night client: renders server state, sends intents. The server is authoritative. */
(() => {
  'use strict';
  const socket = io({ transports: ['websocket', 'polling'] });
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n || 0).toLocaleString();
  const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const mobileMQ = matchMedia('(max-width: 760px)');
  const sheetMQ = matchMedia('(max-width: 1024px)');

  let state = null;
  let roomId = null;
  let clockOffset = 0;
  let actionKey = '';
  let raiseOpen = false;
  let raiseTo = 0;
  let activeTab = 'players';
  let seenChat = 0;
  let sheetOpen = false;
  let seenBoardLen = 0;
  let seenHandNo = 0;
  let soundOn = localStorage.getItem('pn_sound') !== 'off';

  // ───────── storage ─────────
  const tokenKey = (r) => `pn_token_${r}`;
  // Per-tab identity (sessionStorage) so several players can share one device; localStorage backup for "Rejoin as…".
  const getToken = (r) => sessionStorage.getItem(tokenKey(r));
  const getSaved = (r) => { try { return JSON.parse(localStorage.getItem(tokenKey(r)) || 'null'); } catch { return null; } };
  const forget = (r) => { sessionStorage.removeItem(tokenKey(r)); localStorage.removeItem(tokenKey(r)); };

  // ───────── utilities ─────────
  let toastTimer;
  function toast(msg, ok = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = `toast${ok ? ' ok' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }
  function emit(event, payload) {
    return new Promise((resolve) => {
      socket.timeout(8000).emit(event, payload, (err, res) => {
        if (err) { toast('Connection problem, please retry'); return resolve({ ok: false }); }
        if (!res.ok) toast(res.error || 'Something went wrong');
        resolve(res);
      });
    });
  }
  function yourTurnAlert() {
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
    if (!soundOn) return;
    try {
      const ctx = yourTurnAlert.ctx || (yourTurnAlert.ctx = new (window.AudioContext || window.webkitAudioContext)());
      [880, 1175].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = f; g.gain.value = 0.05;
        o.connect(g); g.connect(ctx.destination);
        o.start(ctx.currentTime + i * 0.12); o.stop(ctx.currentTime + i * 0.12 + 0.1);
      });
    } catch { /* ignore */ }
  }
  function avatarColor(name) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return `hsl(${h} 65% 48%)`;
  }
  const avatar = (name) => `<span class="avatar" style="background:${avatarColor(name)}">${esc(String(name).charAt(0).toUpperCase())}</span>`;
  function cardHTML(c, cls = '') {
    if (!c) return `<div class="card slot ${cls}"></div>`;
    if (c === '??') return `<div class="card back ${cls}"></div>`;
    const r = c[0] === 'T' ? '10' : c[0];
    const red = c[1] === 'h' || c[1] === 'd';
    return `<div class="card ${red ? 'red' : ''} ${cls}"><span class="r">${r}</span><span class="s">${SUIT[c[1]]}</span></div>`;
  }
  function setHTML(sel, html) {
    const el = typeof sel === 'string' ? $(sel) : sel;
    if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
  }

  // Keep the phone screen awake while at the table.
  let wakeLock = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* not supported */ }
  }
  document.addEventListener('visibilitychange', () => { if (roomId) keepAwake(); });

  // ───────── hand description (client-side, for your own cards only) ─────────
  const RANKS = '23456789TJQKA';
  const rv = (c) => RANKS.indexOf(c[0]) + 2;
  const ONE = { 14: 'Ace', 13: 'King', 12: 'Queen', 11: 'Jack', 10: 'Ten', 9: 'Nine', 8: 'Eight', 7: 'Seven', 6: 'Six', 5: 'Five', 4: 'Four', 3: 'Three', 2: 'Two' };
  const MANY = { 14: 'Aces', 13: 'Kings', 12: 'Queens', 11: 'Jacks', 10: 'Tens', 9: 'Nines', 8: 'Eights', 7: 'Sevens', 6: 'Sixes', 5: 'Fives', 4: 'Fours', 3: 'Threes', 2: 'Twos' };
  function eval5(cards) {
    const ranks = cards.map(rv).sort((a, b) => b - a);
    const flush = cards.every((c) => c[1] === cards[0][1]);
    const uniq = [...new Set(ranks)];
    let sh = 0;
    if (uniq.length === 5) { if (uniq[0] - uniq[4] === 4) sh = uniq[0]; else if (uniq[0] === 14 && uniq[1] === 5) sh = 5; }
    const cnt = {};
    for (const r of ranks) cnt[r] = (cnt[r] || 0) + 1;
    const gr = Object.entries(cnt).map(([r, c]) => [+r, c]).sort((a, b) => b[1] - a[1] || b[0] - a[0]);
    const g = gr.map((x) => x[0]);
    if (sh && flush) return [8, sh];
    if (gr[0][1] === 4) return [7, ...g];
    if (gr[0][1] === 3 && gr[1][1] === 2) return [6, ...g];
    if (flush) return [5, ...ranks];
    if (sh) return [4, sh];
    if (gr[0][1] === 3) return [3, ...g];
    if (gr[0][1] === 2 && gr[1][1] === 2) return [2, ...g];
    if (gr[0][1] === 2) return [1, ...g];
    return [0, ...ranks];
  }
  function cmp(a, b) { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; }
  function describeHand(hole, board) {
    if (!hole || hole.length !== 2 || hole.includes('??')) return '';
    if (board.length < 3) {
      const [a, b] = hole.map(rv).sort((x, y) => y - x);
      if (a === b) return `Pocket ${MANY[a]}`;
      return `${ONE[a]}-${ONE[b]}${hole[0][1] === hole[1][1] ? ' suited' : ''}`;
    }
    const all = [...hole, ...board];
    let best = null;
    const pick = (start, chosen) => {
      if (chosen.length === 5) { const s = eval5(chosen); if (!best || cmp(s, best) > 0) best = s; return; }
      for (let i = start; i <= all.length - (5 - chosen.length); i++) pick(i + 1, [...chosen, all[i]]);
    };
    pick(0, []);
    const [c, a, b] = best;
    return [
      `${ONE[a]} high`, `Pair of ${MANY[a]}`, `Two pair, ${MANY[a]} & ${MANY[b]}`, `Three ${MANY[a]}`,
      `Straight, ${ONE[a]} high`, 'Flush', `Full house, ${MANY[a]} full of ${MANY[b]}`, `Four ${MANY[a]}`,
      a === 14 ? 'Royal flush!' : `Straight flush, ${ONE[a]} high`,
    ][c];
  }

  // ───────── lobby ─────────
  const params = new URLSearchParams(location.search);
  $('#name').value = localStorage.getItem('pn_name') || '';
  $('#password').value = localStorage.getItem('pn_pw') || '';
  fetch('/api/config').then((r) => r.json()).then((c) => { if (c.passwordRequired) $('#pw-field').classList.remove('hidden'); }).catch(() => {});
  const password = () => { const pw = $('#password').value; if (pw) localStorage.setItem('pn_pw', pw); return pw; };

  if (params.get('room')) {
    const code = params.get('room').toUpperCase();
    $('#room-code').value = code;
    $('#create-box').classList.add('hidden');
    const saved = getSaved(code);
    if (saved && !getToken(code)) {
      const btn = document.createElement('button');
      btn.className = 'btn accent wide';
      btn.textContent = `Rejoin as ${saved.name}`;
      btn.onclick = async () => {
        const res = await emit('joinRoom', { roomId: code, token: saved.token });
        if (res.ok) enterRoom(res); else { forget(code); btn.remove(); lobbyError(res.error); }
      };
      $('#join-box').prepend(btn);
    }
  } else {
    $('#join-btn').classList.replace('primary', 'ghost');
  }

  function lobbyError(msg) { $('#lobby-error').textContent = msg || ''; }
  function rememberName() {
    const n = $('#name').value.trim();
    if (!n) { lobbyError('Please enter your name'); $('#name').focus(); return null; }
    localStorage.setItem('pn_name', n);
    return n;
  }
  function enterRoom(res) {
    roomId = res.roomId;
    sessionStorage.setItem(tokenKey(roomId), res.token);
    localStorage.setItem(tokenKey(roomId), JSON.stringify({ token: res.token, name: res.name }));
    history.replaceState(null, '', `/?room=${roomId}`);
    $('#lobby').classList.add('hidden');
    $('#game').classList.remove('hidden');
    lobbyError('');
    keepAwake();
  }
  $('#create-btn').onclick = async () => {
    const name = rememberName(); if (!name) return;
    const settings = { smallBlind: $('#s-sb').value, bigBlind: $('#s-bb').value, startingStack: $('#s-stack').value, turnSeconds: $('#s-turn').value };
    const res = await emit('createRoom', { name, settings, password: password() });
    if (res.ok) { enterRoom(res); toast('Table created! Tap the room code to invite.', true); } else lobbyError(res.error);
  };
  async function join() {
    const code = $('#room-code').value.trim().toUpperCase();
    if (!code) return lobbyError('Enter the invite code');
    const name = rememberName(); if (!name) return;
    const res = await emit('joinRoom', { roomId: code, name, password: password() });
    if (res.ok) enterRoom(res); else lobbyError(res.error);
  }
  $('#join-btn').onclick = join;
  $('#room-code').onkeydown = (e) => { if (e.key === 'Enter') join(); };
  $('#name').onkeydown = (e) => { if (e.key === 'Enter') ($('#room-code').value ? join() : $('#create-btn').click()); };

  socket.on('connect', async () => {
    $('#conn').classList.remove('off');
    const code = roomId || (params.get('room') || '').toUpperCase();
    const token = code && getToken(code);
    if (!token) return;
    const res = await new Promise((r) => socket.emit('joinRoom', { roomId: code, token }, r));
    if (res && res.ok) enterRoom(res);
    else if (!roomId) { sessionStorage.removeItem(tokenKey(code)); lobbyError(res?.error || ''); }
  });
  socket.on('disconnect', () => $('#conn').classList.add('off'));

  // Invite: native share sheet on phones, clipboard on desktop.
  async function invite() {
    const url = `${location.origin}/?room=${roomId}`;
    if (navigator.share && mobileMQ.matches) {
      try { await navigator.share({ title: 'Poker Night', text: `Join my poker table (code ${roomId})`, url }); return; } catch { /* cancelled */ return; }
    }
    try { await navigator.clipboard.writeText(url); toast('Invite link copied. Send it to your friends!', true); }
    catch { prompt('Copy this invite link:', url); }
  }
  $('#share-btn').onclick = invite;

  // ───────── state ─────────
  socket.on('state', (s) => {
    state = s;
    clockOffset = s.serverTime - Date.now();
    render();
  });
  mobileMQ.addEventListener('change', () => { document.querySelectorAll('[data-k]').forEach((el) => delete el.dataset.k); actionKey = ''; render(); });

  function render() {
    if (!state) return;
    renderTop();
    renderTable();
    renderMyHand();
    renderActions();
    renderSidebar();
  }

  // ───────── top bar + menu ─────────
  function renderTop() {
    const s = state;
    $('#room-id').textContent = s.roomId;
    $('#blinds').textContent = `Blinds ${fmt(s.settings.smallBlind)}/${fmt(s.settings.bigBlind)}`;
    $('#hand-no').textContent = s.handNumber ? `Hand #${s.handNumber}` : 'Not started';
    renderMenu();
  }
  function renderMenu() {
    const s = state, me = s.me;
    let html = `<div class="menu-info">Room ${esc(s.roomId)} · blinds ${fmt(s.settings.smallBlind)}/${fmt(s.settings.bigBlind)} · ${s.settings.turnSeconds}s turns</div>`;
    html += '<button class="mi" data-menu="invite">📨 Invite friends</button>';
    if (s.isHost) {
      html += '<div class="sep"></div>';
      html += s.running ? '<button class="mi" data-host="pause">⏸ Pause after this hand</button>' : '<button class="mi" data-host="start">▶ Start game</button>';
      html += '<button class="mi" data-menu="settings">⚙ Table settings</button>';
    }
    if (me && me.seat !== null) {
      html += '<div class="sep"></div>';
      html += me.sittingOut ? '<button class="mi" data-me="sitIn">🙋 Sit back in</button>' : '<button class="mi" data-me="sitOut">☕ Sit out</button>';
      if (me.chips === 0) html += `<button class="mi" data-me="rebuy">💰 Rebuy ${fmt(s.settings.startingStack)}</button>`;
    }
    html += `<button class="mi" data-menu="sound">${soundOn ? '🔔 Sound on' : '🔕 Sound off'}</button>`;
    html += '<div class="sep"></div><button class="mi danger" data-me="leave">🚪 Leave table</button>';
    setHTML('#menu', html);
  }
  const closeMenu = () => $('#menu').classList.add('hidden');
  $('#menu-btn').onclick = (e) => { e.stopPropagation(); $('#menu').classList.toggle('hidden'); };

  // Bottom sheet (phones)
  function setSheet(open) {
    sheetOpen = open;
    $('#sidebar').classList.toggle('open', open);
    $('#scrim').classList.toggle('hidden', !open);
    if (open) markTabSeen();
  }
  $('#panel-btn').onclick = () => setSheet(true);
  $('#sheet-close').onclick = () => setSheet(false);
  $('#scrim').onclick = () => setSheet(false);

  document.addEventListener('click', async (e) => {
    if (!e.target.closest('#menu') && !e.target.closest('#menu-btn')) closeMenu();
    if (raiseOpen && !e.composedPath().includes($('#action-bar'))) { raiseOpen = false; renderActions(); }
    const mm = e.target.closest('[data-menu]');
    if (mm) {
      closeMenu();
      const k = mm.dataset.menu;
      if (k === 'invite') invite();
      if (k === 'settings') openSettings();
      if (k === 'sound') { soundOn = !soundOn; localStorage.setItem('pn_sound', soundOn ? 'on' : 'off'); renderMenu(); }
      return;
    }
    const h = e.target.closest('[data-host]');
    if (h) { closeMenu(); return emit('host', { cmd: h.dataset.host, target: h.dataset.target }); }
    const m = e.target.closest('[data-me]');
    if (m) {
      closeMenu();
      const cmd = m.dataset.me;
      if (cmd === 'leave' && !confirm('Leave the table? Your results stay on the leaderboard.')) return;
      const res = await emit('player', { cmd, seat: m.dataset.seat });
      if (cmd === 'leave' && res.ok) { forget(roomId); location.href = '/'; }
      return;
    }
    const k = e.target.closest('[data-kick]');
    if (k && confirm(`Remove ${k.dataset.name} from the table?`)) return emit('host', { cmd: 'kick', target: k.dataset.kick });
    const tr = e.target.closest('[data-transfer]');
    if (tr && confirm(`Make ${tr.dataset.name} the host?`)) return emit('host', { cmd: 'transfer', target: tr.dataset.transfer });
  });

  // ───────── table (explicit stadium coordinates: zero card/seat/bet overlap) ─────────
  // Index d = 0..7 clockwise from viewer (0 = bottom center).
  const LAYOUT_WIDE = [
    { seat: [50, 93], bet: [50, 76], btn: [59, 86] }, // 0: bottom center (You)
    { seat: [21, 88], bet: [28, 72], btn: [30, 82] }, // 1: bottom-left rail
    { seat: [7,  50], bet: [21, 50], btn: [15, 62] }, // 2: middle-left end
    { seat: [21, 13], bet: [28, 28], btn: [30, 19] }, // 3: top-left rail
    { seat: [50, 9],  bet: [50, 24], btn: [41, 16] }, // 4: top-center rail
    { seat: [79, 13], bet: [72, 28], btn: [70, 19] }, // 5: top-right rail
    { seat: [93, 50], bet: [79, 50], btn: [85, 38] }, // 6: middle-right end
    { seat: [79, 88], bet: [72, 72], btn: [70, 82] }, // 7: bottom-right rail
  ];
  // Portrait phone: side seats sit ABOVE (y=33.5%) and BELOW (y=76.5%) the middle band,
  // leaving the entire horizontal center (y=43%..64%) 100% clear for the 5 community cards.
  const LAYOUT_TALL = [
    { seat: [50, 93.5], bet: [50, 80.5], btn: [68, 90] }, // 0: bottom center (You)
    { seat: [14, 78.5], bet: [35, 73],   btn: [28, 82] }, // 1: lower-left rail
    { seat: [14, 31],   bet: [35, 35.5], btn: [28, 28] }, // 2: upper-left rail
    { seat: [15, 9.5],  bet: [34, 21],   btn: [28, 13] }, // 3: top-left rail
    { seat: [50, 8],    bet: [50, 21],   btn: [63, 12] }, // 4: top-center rail
    { seat: [85, 9.5],  bet: [66, 21],   btn: [72, 13] }, // 5: top-right rail
    { seat: [86, 31],   bet: [65, 35.5], btn: [72, 28] }, // 6: upper-right rail
    { seat: [86, 78.5], bet: [65, 73],   btn: [72, 82] }, // 7: lower-right rail
  ];
  function slotFor(d) {
    const L = (mobileMQ.matches ? LAYOUT_TALL : LAYOUT_WIDE)[d];
    return {
      seat: { left: L.seat[0], top: L.seat[1] },
      bet:  { left: L.bet[0],  top: L.bet[1] },
      btn:  { left: L.btn[0],  top: L.btn[1] },
    };
  }
  function winners() {
    const h = state.hand;
    const seats = new Set(), cards = new Set();
    if (h && h.finished && h.result) {
      for (const p of h.result.pots) for (const w of p.winners) seats.add(w.seat);
      for (const hh of h.result.hands) if (seats.has(hh.seat)) hh.best.forEach((c) => cards.add(c));
    }
    return { seats, cards, showdown: !!(h && h.finished && h.result && !h.result.uncontested) };
  }

  function renderTable() {
    const s = state, h = s.hand;
    const mySeat = s.me ? s.me.seat : null;
    const disp = (seat) => (mySeat === null ? seat : (seat - mySeat + 8) % 8);

    const last = [...s.log].reverse().find((l) => l.kind !== 'system') || s.log[s.log.length - 1];
    $('#dealer-bubble').textContent = last ? last.text : 'Welcome!';
    const stTag = $('#street-tag');
    if (h) {
      stTag.textContent = h.finished ? (h.result?.uncontested ? 'HAND OVER' : 'SHOWDOWN') : h.stage.toUpperCase();
      stTag.classList.remove('hidden');
    } else stTag.classList.add('hidden');

    const W = winners();
    const board = h ? h.board : [];
    const hNo = h ? h.number : 0;
    if (hNo !== seenHandNo) seenBoardLen = 0;
    let bhtml = '';
    for (let i = 0; i < 5; i++) {
      const c = board[i];
      const fresh = c && i >= seenBoardLen ? 'deal' : '';
      bhtml += c ? cardHTML(c, `${fresh} ${W.showdown ? (W.cards.has(c) ? 'win' : 'dim') : ''}`.trim()) : cardHTML(null);
    }
    seenBoardLen = board.length;
    setHTML('#board', bhtml);

    // Pot / winner banner / start CTA
    const pot = $('#pot');
    let potHTML = '', potCls = 'pot';
    if (h && h.finished && h.result) {
      const p0 = h.result.pots[0];
      const names = [...new Set(h.result.pots.flatMap((p) => p.winners.map((w) => w.name)))];
      const total = h.result.pots.reduce((a, p) => a + p.amount, 0);
      const hand = p0?.winners[0]?.hand;
      potHTML = `🏆 ${names.map(esc).join(' & ')} win${names.length > 1 ? '' : 's'} ${fmt(total)}${hand ? ` · ${esc(hand)}` : ''}`;
      potCls = 'pot win';
    } else if (h && h.totalPot) {
      potHTML = `<span class="chip"></span>Pot ${fmt(h.totalPot)}`;
    } else if (!s.running) {
      if (s.isHost) { potHTML = '▶ Start game'; potCls = 'pot cta'; } else potHTML = 'Waiting for the host to start…';
    } else potHTML = 'Waiting for players…';
    if (pot.dataset.k !== potCls + potHTML) { pot.className = potCls; pot.innerHTML = potHTML; pot.dataset.k = potCls + potHTML; }
    pot.onclick = potCls === 'pot cta' ? () => emit('host', { cmd: 'start' }) : null;

    // Seats
    let html = '';
    for (let seat = 0; seat < s.maxSeats; seat++) {
      const p = s.seats[seat];
      const d = disp(seat);
      const slot = slotFor(d);
      const pos = slot.seat;
      if (!p) {
        const canSit = s.me && s.me.seat === null && !s.me.left;
        if (!canSit && s.running) continue; // keep running table clutter-free when already seated
        html += `<div class="seat empty" style="left:${pos.left}%;top:${pos.top}%"><div class="plate">${canSit ? `<button class="btn small primary" data-me="sit" data-seat="${seat}">Sit</button>` : `Seat ${seat + 1}`}</div></div>`;
        continue;
      }
      const isMe = p.pid === s.you;
      const turn = h && !h.finished && h.toAct === seat;
      const won = W.seats.has(seat);
      const cls = ['seat', isMe && 'me', turn && 'turn', p.folded && 'folded', !p.connected && 'offline', won && 'winner'].filter(Boolean).join(' ');
      // Your own cards are shown big in the dock; on the table only opponents' cards.
      const cards = p.cards && !isMe ? p.cards.map((c) => cardHTML(c, `sm ${W.showdown && won && W.cards.has(c) ? 'win' : ''}`)).join('') : '';
      let tag = '', tagCls = 'tag';
      if (won && h.result) { const amt = h.result.pots.flatMap((x) => x.winners).filter((w) => w.seat === seat).reduce((a, w) => a + w.amount, 0); tag = `+${fmt(amt)}`; tagCls += ' win'; }
      else if (p.allIn) { tag = 'ALL-IN'; tagCls += ' allin'; }
      else if (p.handName && W.showdown) tag = esc(p.handName);
      else if (p.lastAction) tag = esc(p.lastAction);
      else if (p.sittingOut) tag = 'Sitting out';
      else if (!p.inHand && h && !h.finished) tag = 'Next hand';
      else if (p.chips === 0) tag = 'Busted';
      html += `<div class="${cls}" style="left:${pos.left}%;top:${pos.top}%">
        ${cards ? `<div class="hole">${cards}</div>` : ''}
        <div class="plate">${p.isHost ? '<span class="host-crown" title="Host">👑</span>' : ''}${avatar(p.name)}<div class="info"><div class="nm">${esc(isMe ? 'You' : p.name)}</div><div class="ch">${fmt(p.chips)}</div></div>${turn ? '<div class="timer" data-timer></div>' : ''}</div>
        <div class="${tagCls}">${tag}</div></div>`;
      if (p.bet > 0) {
        const bp = slot.bet;
        html += `<div class="bet" style="left:${bp.left}%;top:${bp.top}%"><span class="chip"></span>${fmt(p.bet)}</div>`;
      }
      if (h && h.button === seat) {
        const dp = slot.btn;
        html += `<div class="dbtn" style="left:${dp.left}%;top:${dp.top}%" title="Dealer button">D</div>`;
      }
    }
    setHTML('#seats', html);
  }

  // ───────── my hand (dock) ─────────
  function renderMyHand() {
    const s = state, h = s.hand;
    const hNo = h ? h.number : 0;
    const fresh = hNo && hNo !== seenHandNo ? 'deal' : '';
    seenHandNo = hNo;
    const mine = s.me && s.me.seat !== null ? s.seats[s.me.seat] : null;
    if (!h || !mine || !mine.cards || !mine.cards.length) { setHTML('#my-hand', ''); return; }
    const W = winners();
    const won = W.seats.has(s.me.seat);
    const cards = mine.cards.map((c) => cardHTML(c, `lg ${fresh} ${W.showdown && won && W.cards.has(c) ? 'win' : ''}${mine.folded ? ' dim' : ''}`)).join('');
    let name = describeHand(mine.cards, h.board);
    let sub = `${fmt(mine.chips)} chips${mine.bet ? ` · ${fmt(mine.bet)} in` : ''}`;
    if (mine.folded) { sub = `Folded · ${sub}`; }
    if (won && h.result) name = `You win! ${name}`;
    const myTurn = !!s.actions;
    setHTML('#my-hand', `<div class="cards">${cards}</div><div class="hand-info"><div class="hand-name">${esc(name)}</div><div class="hand-sub">${sub}</div>${myTurn ? '<div class="my-timer"><i data-timer></i></div>' : ''}</div>`);
  }

  // ───────── actions ─────────
  function infoText() {
    const s = state, h = s.hand;
    if (!s.me || s.me.left) return 'You left this table.';
    if (s.me.seat === null) return 'You are watching. Tap <b>Sit</b> on an empty seat to play.';
    if (!s.running && (!h || h.finished)) return s.isHost ? 'Everyone here? Tap <b>▶ Start game</b>.' : 'Waiting for the host to start…';
    if (s.me.chips === 0 && (!h || h.finished || !s.seats[s.me.seat]?.inHand)) return 'You are out of chips.';
    if (s.me.sittingOut) return 'You are sitting out.';
    if (!h) return 'Waiting for players…';
    if (h.finished) return 'Next hand starting…';
    const mine = s.seats[s.me.seat];
    if (!mine?.inHand) return 'You\'ll be dealt in next hand.';
    if (mine.folded) return 'You folded. Next hand soon.';
    if (h.toAct === null) return 'Dealing…';
    return `Waiting for <b>${esc(s.seats[h.toAct]?.name)}</b>…`;
  }
  function contextButton() {
    const s = state, h = s.hand;
    if (!s.me || s.me.seat === null || s.me.left) return '';
    if (s.isHost && !s.running && (!h || h.finished)) return '<button class="btn accent wide" data-host="start">▶ Start game</button>';
    if (s.me.chips === 0 && (!h || h.finished || !s.seats[s.me.seat]?.inHand)) return `<button class="btn accent wide" data-me="rebuy">💰 Rebuy ${fmt(s.settings.startingStack)}</button>`;
    if (s.me.sittingOut) return '<button class="btn green wide" data-me="sitIn">🙋 Sit back in</button>';
    return '';
  }

  function presetsFor(a, h) {
    const potAfterCall = h.totalPot + a.toCall;
    const clamp = (v) => Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, Math.round(v)));
    return [
      ['Min', a.minRaiseTo],
      ['½ Pot', clamp(a.currentBet + potAfterCall / 2)],
      ['¾ Pot', clamp(a.currentBet + potAfterCall * 0.75)],
      ['Pot', clamp(a.currentBet + potAfterCall)],
      ['All-in', a.maxRaiseTo],
    ];
  }

  function renderActions() {
    const s = state, a = s.actions, h = s.hand;
    const bar = $('#action-bar');
    const key = a ? `A|${h.number}|${h.toAct}|${a.currentBet}|${a.myBet}|${a.canRaise}|${a.maxRaiseTo}|${raiseOpen}|${raiseTo}` : `I|${infoText()}|${contextButton()}`;
    if (key === actionKey) return;
    const wasMyTurn = actionKey.startsWith('A|');
    if (!a) { raiseOpen = false; }
    actionKey = key;
    if (!a) { bar.innerHTML = `<div class="info">${infoText()}</div>${contextButton()}`; return; }
    if (!wasMyTurn) { yourTurnAlert(); raiseTo = a.minRaiseTo; raiseOpen = false; }
    raiseTo = Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, raiseTo || a.minRaiseTo));

    const allInCall = !a.canCheck && a.toCall >= s.me.chips;
    const verb = a.isBet ? 'Bet' : 'Raise';
    let html = '';
    if (raiseOpen && a.canRaise) {
      const step = Math.max(1, s.settings.bigBlind);
      html += `<div class="raise-panel">
        <div class="presets">${presetsFor(a, h).map(([l, v]) => `<button data-preset="${v}" class="${v === raiseTo ? 'on' : ''}">${l}</button>`).join('')}</div>
        <div class="slider-row">
          <button class="step" data-step="-${step}">−</button>
          <input type="range" id="raise-range" min="${a.minRaiseTo}" max="${a.maxRaiseTo}" step="1" value="${raiseTo}" />
          <button class="step" data-step="${step}">+</button>
          <div class="amount" id="raise-amount">${fmt(raiseTo)}</div>
        </div></div>`;
    }
    const callBtn = a.canCheck
      ? '<button class="act check" data-act="check">Check<span class="kbd">C</span></button>'
      : `<button class="act call" data-act="call">${allInCall ? 'All-in' : 'Call'}<small>${fmt(a.toCall)}</small></button>`;
    let raiseBtn = '';
    if (a.canRaise) {
      raiseBtn = raiseOpen
        ? `<button class="act raise open" data-act="raise" id="raise-btn">${raiseTo === a.maxRaiseTo ? 'All-in' : `${verb} to`}<small id="raise-btn-amt">${fmt(raiseTo)}</small></button>`
        : `<button class="act raise" data-open-raise>${verb}<small>${fmt(a.minRaiseTo)}+</small></button>`;
    }
    html += `<div class="actions ${a.canRaise ? '' : 'two'}">
      <button class="act fold" data-act="fold">Fold<span class="kbd">F</span></button>${callBtn}${raiseBtn}</div>`;
    bar.innerHTML = html;

    const range = $('#raise-range');
    if (range) range.oninput = () => setRaise(range.value, false);
  }
  function setRaise(v, rerender = true) {
    const a = state.actions;
    if (!a) return;
    raiseTo = Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, Math.floor(Number(v) || 0)));
    if (rerender) { renderActions(); return; }
    // live update while dragging (no re-render so the slider keeps focus)
    $('#raise-amount').textContent = fmt(raiseTo);
    const btn = $('#raise-btn');
    if (btn) btn.innerHTML = `${raiseTo === a.maxRaiseTo ? 'All-in' : `${a.isBet ? 'Bet' : 'Raise'} to`}<small>${fmt(raiseTo)}</small>`;
    document.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('on', Number(b.dataset.preset) === raiseTo));
    actionKey = actionKey.replace(/\|[^|]*$/, `|${raiseTo}`);
  }

  async function sendAction(type) {
    const amount = type === 'raise' ? raiseTo : undefined;
    actionKey = '';
    raiseOpen = false;
    const res = await emit('action', { type, amount });
    if (!res.ok) renderActions();
  }
  $('#action-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b) return sendAction(b.dataset.act);
    if (e.target.closest('[data-open-raise]')) { raiseOpen = true; renderActions(); return; }
    const p = e.target.closest('[data-preset]');
    if (p) return setRaise(p.dataset.preset);
    const st = e.target.closest('[data-step]');
    if (st) return setRaise(raiseTo + Number(st.dataset.step));
  });
  document.addEventListener('keydown', (e) => {
    if (!state?.actions || e.target.matches('input:not([type=range]), textarea') || e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f') sendAction('fold');
    else if (k === 'c') sendAction(state.actions.canCheck ? 'check' : 'call');
    else if (k === 'r' && state.actions.canRaise) { if (raiseOpen) sendAction('raise'); else { raiseOpen = true; renderActions(); } }
    else if (k === 'escape' && raiseOpen) { raiseOpen = false; renderActions(); }
    else if (k === 'enter' && raiseOpen) sendAction('raise');
  });

  // Shot clock animation
  function tick() {
    const h = state?.hand;
    if (h && h.deadline && !h.finished) {
      const left = Math.max(0, h.deadline - (Date.now() + clockOffset));
      const frac = left / h.turnMs;
      const cls = frac < 0.2 ? ' crit' : frac < 0.45 ? ' warn' : '';
      document.querySelectorAll('[data-timer]').forEach((t) => {
        t.style.width = `${frac * 100}%`;
        t.className = t.tagName === 'I' ? cls.trim() : `timer${cls}`;
      });
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ───────── sidebar / sheet ─────────
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
    activeTab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-body').forEach((x) => x.classList.toggle('hidden', x.id !== `tab-${activeTab}`));
    markTabSeen();
    if (activeTab === 'chat' && !sheetMQ.matches) $('#chat-input').focus();
    if (activeTab === 'alltime') loadAllTime();
    render();
  }));
  function markTabSeen() {
    if (activeTab === 'chat' && (sheetOpen || !sheetMQ.matches)) seenChat = state?.chat.length || 0;
    updateBadges();
  }
  function updateBadges() {
    const unread = (state?.chat.length || 0) - seenChat;
    for (const id of ['#chat-badge', '#chat-badge-m']) {
      $(id).textContent = unread;
      $(id).classList.toggle('hidden', unread <= 0);
    }
  }

  const signed = (n) => `<span class="${n >= 0 ? 'pos' : 'neg'}">${n >= 0 ? '+' : ''}${fmt(n)}</span>`;

  function renderSidebar() {
    const s = state;
    const meRow = s.leaderboard.find((p) => p.pid === s.you);
    const st = meRow?.stats;
    let html = '';
    if (st) {
      const winRate = st.handsPlayed ? Math.round((st.handsWon / st.handsPlayed) * 100) : 0;
      html += `<h4>You tonight</h4><div class="stat-grid">
        <div class="stat"><b>${signed(meRow.net)}</b><span>Net</span></div>
        <div class="stat"><b>${st.handsWon}/${st.handsPlayed}</b><span>Hands won</span></div>
        <div class="stat"><b>${winRate}%</b><span>Win rate</span></div>
        <div class="stat"><b>${fmt(st.biggestPot)}</b><span>Biggest pot</span></div>
        <div class="stat"><b>${st.potsWon}</b><span>Pots won</span></div>
        <div class="stat"><b>${meRow.buyIns}</b><span>Buy-ins</span></div></div>`;
    }
    html += `<h4>Leaderboard · ${s.handNumber} hands</h4>`;
    s.leaderboard.forEach((p, i) => {
      const status = p.left ? 'left' : !p.connected ? 'offline' : p.seat === null ? 'watching' : p.sittingOut ? 'sitting out' : `${p.stats.potsWon} pots · ${p.buyIns} buy-in${p.buyIns === 1 ? '' : 's'}`;
      const tools = s.isHost && p.pid !== s.you && !p.left
        ? `<span class="tools"><button class="mini" title="Make host" data-transfer="${p.pid}" data-name="${esc(p.name)}">Make host</button><button class="mini danger" title="Remove from table" data-kick="${p.pid}" data-name="${esc(p.name)}">Remove</button></span>` : '';
      html += `<div class="lb-row"><span class="rank">${i + 1}</span>${avatar(p.name)}
        <div class="who"><b>${p.pid === s.hostId ? '👑 ' : ''}${esc(p.name)}${p.pid === s.you ? ' (you)' : ''}</b><span class="small-muted">${status}</span></div>
        <div class="nums"><b>${signed(p.net)}</b><span class="small-muted">${fmt(p.chips)} chips</span></div>${tools}</div>`;
    });
    setHTML('#tab-players', html);

    let hh = s.history.length ? '' : '<p class="small-muted">No hands played yet.</p>';
    for (const x of s.history) {
      hh += `<div class="hist"><div class="top"><span>Hand #${x.number}</span><span class="pos">Pot ${fmt(x.pot)}</span></div>
        <div>${x.board.length ? x.board.map((c) => cardHTML(c, 'xs')).join('') : '<span class="small-muted">No flop</span>'}</div>
        <div class="line">🏆 ${x.winners.map((w) => `<b>${esc(w.name)}</b> +${fmt(w.amount)}`).join(', ')}</div>
        ${x.hands.map((sh) => `<div class="line">${esc(sh.name)}: ${sh.hole.map((c) => cardHTML(c, 'xs')).join('')} ${esc(sh.hand)}</div>`).join('')}</div>`;
    }
    setHTML('#tab-history', hh);

    setHTML('#tab-log', [...s.log].reverse().map((l) => `<div class="log-line ${l.kind}"><time>${new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>${esc(l.text)}</div>`).join(''));

    const list = $('#chat-list');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    setHTML('#chat-list', s.chat.map((m) => `<div class="chat-msg ${m.pid === s.you ? 'mine' : ''}"><b>${esc(m.name)}</b>${esc(m.text)}</div>`).join('') || '<p class="small-muted">Say hi 👋</p>');
    if (atBottom) list.scrollTop = list.scrollHeight;
    markTabSeen();
  }

  $('#chat-form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('#chat-input').value.trim();
    if (!text) return;
    emit('chat', { text });
    $('#chat-input').value = '';
  };

  async function loadAllTime() {
    setHTML('#tab-alltime', '<p class="small-muted">Loading…</p>');
    const res = await emit('sessions', {});
    if (!res.ok) return;
    let html = '<h4>All-time standings</h4>';
    if (!res.allTime.length) html += '<p class="small-muted">Results appear here after the first hand.</p>';
    res.allTime.forEach((p, i) => {
      html += `<div class="lb-row"><span class="rank">${i === 0 ? '🏆' : i + 1}</span>${avatar(p.name)}
        <div class="who"><b>${esc(p.name)}</b><span class="small-muted">${p.nights} night${p.nights === 1 ? '' : 's'} · ${p.potsWon} pots · best ${fmt(p.bestNight)}</span></div>
        <div class="nums"><b>${signed(p.net)}</b><span class="small-muted">${p.handsWon}/${p.handsPlayed} hands</span></div></div>`;
    });
    html += '<h4>Past nights</h4>';
    for (const s of res.sessions) {
      const d = new Date(s.startedAt);
      html += `<div class="hist"><div class="top"><span>${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</span><span class="small-muted">${s.hands} hands · ${esc(s.blinds)}</span></div>
        ${s.players.map((p) => `<div class="line"><b>${esc(p.name)}</b> ${signed(p.net)} · ${p.potsWon} pots${p.buyIns > 1 ? ` · ${p.buyIns} buy-ins` : ''}</div>`).join('')}</div>`;
    }
    setHTML('#tab-alltime', html);
  }

  // ───────── settings dialog ─────────
  function openSettings() {
    const f = $('#settings-form');
    for (const [k, v] of Object.entries(state.settings)) if (f.elements[k]) f.elements[k].value = v;
    $('#settings-dialog').showModal();
  }
  $('#settings-dialog').addEventListener('close', async () => {
    if ($('#settings-dialog').returnValue !== 'save') return;
    const f = $('#settings-form');
    const settings = Object.fromEntries(['smallBlind', 'bigBlind', 'startingStack', 'turnSeconds'].map((k) => [k, f.elements[k].value]));
    const res = await emit('host', { cmd: 'settings', settings });
    if (res.ok) toast('Settings saved', true);
  });
})();
