/* Poker Night client: renders server state, sends intents. The server is authoritative. */
(() => {
  'use strict';
  const socket = io({ transports: ['websocket', 'polling'] });
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n || 0).toLocaleString();
  const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };

  let state = null;
  let roomId = null;
  let clockOffset = 0;
  let actionKey = '';
  let activeTab = 'players';
  let seenChat = 0;
  let lastLogLen = 0;

  const tokenKey = (r) => `pn_token_${r}`;
  // Per-tab identity (sessionStorage) so several players can share one computer;
  // localStorage keeps a backup so a closed tab can "Rejoin as …" from the lobby.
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
  function beep() {
    try {
      const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.06;
      o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.12);
    } catch { /* ignore */ }
  }
  function cardHTML(c, cls = '') {
    if (!c) return `<div class="card slot ${cls}"></div>`;
    if (c === '??') return `<div class="card back ${cls}"></div>`;
    const r = c[0] === 'T' ? '10' : c[0];
    const red = c[1] === 'h' || c[1] === 'd';
    return `<div class="card ${red ? 'red' : ''} ${cls}"><span class="r">${r}</span><span class="s">${SUIT[c[1]]}</span></div>`;
  }

  // ───────── lobby ─────────
  const params = new URLSearchParams(location.search);
  $('#name').value = localStorage.getItem('pn_name') || '';
  $('#password').value = localStorage.getItem('pn_pw') || '';
  fetch('/api/config').then((r) => r.json()).then((c) => { if (c.passwordRequired) $('#pw-field').classList.remove('hidden'); }).catch(() => {});
  const password = () => {
    const pw = $('#password').value;
    if (pw) localStorage.setItem('pn_pw', pw);
    return pw;
  };
  if (params.get('room')) {
    const code = params.get('room').toUpperCase();
    $('#room-code').value = code;
    $('#create-btn').closest('.box').previousElementSibling.classList.add('hidden'); // hide "or"
    $('#create-btn').closest('.box').classList.add('hidden');
    const saved = getSaved(code);
    if (saved && !getToken(code)) {
      const btn = document.createElement('button');
      btn.className = 'btn gold wide';
      btn.textContent = `Rejoin as ${saved.name}`;
      btn.onclick = async () => {
        const res = await emit('joinRoom', { roomId: code, token: saved.token });
        if (res.ok) enterRoom(res); else { forget(code); btn.remove(); lobbyError(res.error); }
      };
      $('#join-box').appendChild(btn);
    }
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
  }
  $('#create-btn').onclick = async () => {
    const name = rememberName(); if (!name) return;
    const settings = { smallBlind: $('#s-sb').value, bigBlind: $('#s-bb').value, startingStack: $('#s-stack').value, turnSeconds: $('#s-turn').value };
    const res = await emit('createRoom', { name, settings, password: password() });
    if (res.ok) { enterRoom(res); copyInvite(); } else lobbyError(res.error);
  };
  async function join() {
    const code = $('#room-code').value.trim().toUpperCase();
    if (!code) return lobbyError('Enter the invite code');
    const name = rememberName();
    if (!name) return;
    const res = await emit('joinRoom', { roomId: code, name, password: password() });
    if (res.ok) enterRoom(res); else lobbyError(res.error);
  }
  $('#join-btn').onclick = join;
  $('#room-code').onkeydown = (e) => { if (e.key === 'Enter') join(); };
  $('#name').onkeydown = (e) => { if (e.key === 'Enter') ($('#room-code').value ? join() : $('#create-btn').click()); };

  // Auto-rejoin (refresh / reconnect) using the secret token.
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

  function copyInvite() {
    const link = `${location.origin}/?room=${roomId}`;
    (navigator.clipboard?.writeText(link) || Promise.reject()).then(
      () => toast('Invite link copied. Send it to your friends!', true),
      () => prompt('Copy this invite link:', link),
    );
  }
  $('#copy-invite').onclick = copyInvite;

  // ───────── state ─────────
  socket.on('state', (s) => {
    state = s;
    clockOffset = s.serverTime - Date.now();
    render();
  });

  function render() {
    if (!state) return;
    renderTop();
    renderTable();
    renderActions();
    renderSidebar();
  }

  function renderTop() {
    const s = state;
    $('#room-id').textContent = s.roomId;
    $('#blinds').textContent = `Blinds ${fmt(s.settings.smallBlind)}/${fmt(s.settings.bigBlind)}`;
    $('#hand-no').textContent = s.handNumber ? `Hand #${s.handNumber}` : 'Not started';
    const hc = $('#host-controls');
    hc.innerHTML = s.isHost
      ? `${s.running ? '<button class="btn small" data-host="pause">⏸ Pause</button>' : '<button class="btn small green" data-host="start">▶ Start game</button>'}
         <button class="btn small" id="open-settings">⚙ Settings</button>`
      : '';
    const me = s.me;
    const mc = $('#me-controls');
    let html = '';
    if (me && me.seat !== null) {
      html += me.sittingOut ? '<button class="btn small green" data-me="sitIn">Sit in</button>' : '<button class="btn small" data-me="sitOut">Sit out</button>';
      if (me.chips === 0) html += '<button class="btn small gold" data-me="rebuy">Rebuy</button>';
    }
    html += '<button class="btn small danger" data-me="leave">Leave</button>';
    mc.innerHTML = html;
  }

  document.addEventListener('click', async (e) => {
    const h = e.target.closest('[data-host]');
    if (h) return emit('host', { cmd: h.dataset.host, target: h.dataset.target });
    const m = e.target.closest('[data-me]');
    if (m) {
      const cmd = m.dataset.me;
      if (cmd === 'leave' && !confirm('Leave the table? Your session stats stay on the leaderboard.')) return;
      const res = await emit('player', { cmd, seat: m.dataset.seat });
      if (cmd === 'leave' && res.ok) {
        forget(roomId);
        location.href = '/';
      }
      return;
    }
    const k = e.target.closest('[data-kick]');
    if (k && confirm(`Remove ${k.dataset.name} from the table?`)) return emit('host', { cmd: 'kick', target: k.dataset.kick });
    const tr = e.target.closest('[data-transfer]');
    if (tr && confirm(`Make ${tr.dataset.name} the host?`)) return emit('host', { cmd: 'transfer', target: tr.dataset.transfer });
    if (e.target.id === 'open-settings') openSettings();
  });

  // ───────── table ─────────
  function seatPos(displayIdx, rx, ry, extraDeg = 0) {
    const a = ((90 + displayIdx * 45 + extraDeg) * Math.PI) / 180;
    return { left: 50 + rx * Math.cos(a), top: 50 + ry * Math.sin(a) };
  }

  function renderTable() {
    const s = state;
    const h = s.hand;
    const mySeat = s.me ? s.me.seat : null;
    const disp = (seat) => (mySeat === null ? seat : (seat - mySeat + 8) % 8);

    // dealer narration = latest log entry
    const last = [...s.log].reverse().find((l) => l.kind !== 'system') || s.log[s.log.length - 1];
    $('#dealer-bubble').textContent = last ? last.text : 'Welcome!';
    $('#dealer-bubble').title = last ? last.text : '';

    // winning cards highlight
    const winSeats = new Set();
    const winCards = new Set();
    if (h && h.finished && h.result) {
      for (const p of h.result.pots) for (const w of p.winners) winSeats.add(w.seat);
      for (const hh of h.result.hands) if (winSeats.has(hh.seat)) hh.best.forEach((c) => winCards.add(c));
    }
    const showdown = h && h.finished && h.result && !h.result.uncontested;

    // board
    const board = h ? h.board : [];
    let bhtml = '';
    for (let i = 0; i < 5; i++) {
      const c = board[i];
      bhtml += c ? cardHTML(c, showdown ? (winCards.has(c) ? 'win' : 'dim') : '') : cardHTML(null);
    }
    const boardEl = $('#board');
    if (boardEl.dataset.k !== bhtml) { boardEl.innerHTML = bhtml; boardEl.dataset.k = bhtml; }

    // pot
    let pot = '';
    if (h && h.finished && h.result) {
      pot = h.result.pots.map((p) => `${p.name}: ${fmt(p.amount)} → ${p.winners.map((w) => esc(w.name)).join(', ')}`).join(' · ');
    } else if (h && h.totalPot) {
      pot = `Pot ${fmt(h.totalPot)}`;
    } else if (!s.running) {
      pot = s.isHost ? 'Press ▶ Start game when everyone is here' : 'Waiting for the host to start…';
    }
    $('#pot').innerHTML = pot;

    // seats
    let html = '';
    for (let seat = 0; seat < s.maxSeats; seat++) {
      const p = s.seats[seat];
      const d = disp(seat);
      const pos = seatPos(d, 50, 50);
      if (!p) {
        const canSit = s.me && s.me.seat === null && !s.me.left;
        html += `<div class="seat empty" style="left:${pos.left}%;top:${pos.top}%"><div class="hole"></div><div class="plate">${canSit ? `<button class="btn small" data-me="sit" data-seat="${seat}">Sit here</button>` : `<div class="tag">Seat ${seat + 1}</div><div class="tag">Empty</div>`}</div></div>`;
        continue;
      }
      const isMe = p.pid === s.you;
      const turn = h && !h.finished && h.toAct === seat;
      const cls = ['seat', isMe && 'me', turn && 'turn', p.folded && 'folded', !p.connected && 'offline', winSeats.has(seat) && 'winner'].filter(Boolean).join(' ');
      const cards = p.cards ? p.cards.map((c) => cardHTML(c, `sm ${showdown && winSeats.has(seat) && winCards.has(c) ? 'win' : ''}`)).join('') : '';
      let tag = '';
      if (p.allIn) tag = '<span class="badge-allin">ALL-IN</span>';
      else if (p.handName && showdown) tag = esc(p.handName);
      else if (p.lastAction) tag = esc(p.lastAction);
      else if (p.sittingOut) tag = 'Sitting out';
      else if (!p.inHand && h && !h.finished) tag = 'Waiting for next hand';
      else if (p.chips === 0) tag = 'Out of chips';
      html += `<div class="${cls}" style="left:${pos.left}%;top:${pos.top}%">
        <div class="hole">${cards}</div>
        <div class="plate">${p.isHost ? '<span class="crown" title="Host">👑</span>' : ''}
          <div class="nm">${esc(p.name)}${isMe ? ' (you)' : ''}</div>
          <div class="ch">${fmt(p.chips)}</div>
          <div class="tag">${tag}</div>
          ${turn ? '<div class="timer" data-timer></div>' : ''}
        </div></div>`;
      if (p.bet > 0) {
        const bp = seatPos(d, 31, 29);
        html += `<div class="bet" style="left:${bp.left}%;top:${bp.top}%"><span class="chip"></span>${fmt(p.bet)}</div>`;
      }
      if (h && h.button === seat) {
        const dp = seatPos(d, 36, 36, 16);
        html += `<div class="dbtn" style="left:${dp.left}%;top:${dp.top}%" title="Dealer button">D</div>`;
      }
    }
    const seatsEl = $('#seats');
    if (seatsEl.dataset.k !== html) { seatsEl.innerHTML = html; seatsEl.dataset.k = html; }
  }

  // ───────── actions ─────────
  function renderActions() {
    const s = state;
    const a = s.actions;
    const bar = $('#action-bar');
    const h = s.hand;
    const key = a ? `A|${h.number}|${h.toAct}|${a.currentBet}|${a.myBet}|${a.canRaise}|${a.maxRaiseTo}` : `I|${infoText()}`;
    if (key === actionKey) return;
    const wasMyTurn = actionKey.startsWith('A|');
    actionKey = key;
    if (!a) { bar.innerHTML = `<span class="info">${infoText()}</span>`; return; }
    if (!wasMyTurn) beep();

    const potAfterCall = h.totalPot + a.toCall;
    const halfPot = Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, a.currentBet + Math.round(potAfterCall / 2)));
    const fullPot = Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, a.currentBet + potAfterCall));
    const allInIsCall = !a.canRaise && a.toCall >= s.me.chips;
    bar.innerHTML = `
      <span class="info" id="turn-info">Your turn</span>
      <button class="btn danger" data-act="fold">Fold<span class="kbd">F</span></button>
      ${a.canCheck
        ? '<button class="btn" data-act="check">Check<span class="kbd">C</span></button>'
        : `<button class="btn primary" data-act="call">${allInIsCall ? 'All-in' : 'Call'} ${fmt(a.toCall)}<span class="kbd">C</span></button>`}
      ${a.canRaise ? `
        <div class="raise-box">
          <button class="btn" data-preset="${a.minRaiseTo}">Min</button>
          <button class="btn" data-preset="${halfPot}">½ Pot</button>
          <button class="btn" data-preset="${fullPot}">Pot</button>
          <button class="btn" data-preset="${a.maxRaiseTo}">Max</button>
          <input type="range" id="raise-range" min="${a.minRaiseTo}" max="${a.maxRaiseTo}" step="1" value="${a.minRaiseTo}" />
          <input type="number" id="raise-num" min="${a.minRaiseTo}" max="${a.maxRaiseTo}" value="${a.minRaiseTo}" />
        </div>
        <button class="btn gold" data-act="raise" id="raise-btn">${a.isBet ? 'Bet' : 'Raise to'} ${fmt(a.minRaiseTo)}<span class="kbd">R</span></button>` : ''}`;
    if (a.canRaise) {
      const range = $('#raise-range'), num = $('#raise-num'), btn = $('#raise-btn');
      const set = (v) => {
        v = Math.max(a.minRaiseTo, Math.min(a.maxRaiseTo, Math.floor(Number(v) || 0)));
        range.value = v; num.value = v;
        btn.innerHTML = `${v === a.maxRaiseTo ? 'All-in' : a.isBet ? 'Bet' : 'Raise to'} ${fmt(v)}<span class="kbd">R</span>`;
      };
      range.oninput = () => set(range.value);
      num.onchange = () => set(num.value);
      bar.querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => set(b.dataset.preset)));
    }
  }

  function infoText() {
    const s = state;
    const h = s.hand;
    if (!s.me || s.me.left) return 'You left this table.';
    if (s.me.seat === null) return 'You are spectating. Grab an empty seat if one opens up.';
    if (!s.running && (!h || h.finished)) return s.isHost ? 'Game is paused. Press ▶ Start game.' : 'Waiting for the host to start the game…';
    if (s.me.chips === 0 && (!h || h.finished || !s.seats[s.me.seat]?.inHand)) return 'You are out of chips. Hit Rebuy to get back in.';
    if (s.me.sittingOut) return 'You are sitting out. Press "Sit in" to play the next hand.';
    if (!h) return 'Waiting for players…';
    if (h.finished) return 'Next hand coming up…';
    const mine = s.seats[s.me.seat];
    if (!mine?.inHand) return 'You will be dealt in next hand.';
    if (mine.folded) return 'You folded. Sit tight for the next hand.';
    if (h.toAct === null) return 'Dealing…';
    return `Waiting for ${esc(s.seats[h.toAct]?.name)}…`;
  }

  async function sendAction(type) {
    let amount;
    if (type === 'raise') amount = Number($('#raise-num').value);
    actionKey = ''; // force re-render after response
    const res = await emit('action', { type, amount });
    if (!res.ok) renderActions();
  }
  $('#action-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b) sendAction(b.dataset.act);
  });
  document.addEventListener('keydown', (e) => {
    if (!state?.actions || e.target.matches('input, textarea') || e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f') sendAction('fold');
    else if (k === 'c') sendAction(state.actions.canCheck ? 'check' : 'call');
    else if (k === 'r' && state.actions.canRaise) sendAction('raise');
  });

  // shot clock animation
  function tick() {
    if (state?.hand && state.hand.deadline && !state.hand.finished) {
      const left = Math.max(0, state.hand.deadline - (Date.now() + clockOffset));
      const frac = left / state.hand.turnMs;
      const t = document.querySelector('[data-timer]');
      if (t) {
        t.style.width = `${frac * 100}%`;
        t.className = `timer${frac < 0.2 ? ' crit' : frac < 0.45 ? ' warn' : ''}`;
      }
      const info = document.getElementById('turn-info');
      if (info) info.textContent = `Your turn · ${Math.ceil(left / 1000)}s`;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ───────── sidebar ─────────
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
    activeTab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-body').forEach((x) => x.classList.toggle('hidden', x.id !== `tab-${activeTab}`));
    if (activeTab === 'chat') { seenChat = state?.chat.length || 0; $('#chat-badge').classList.add('hidden'); $('#chat-input').focus(); }
    if (activeTab === 'alltime') loadAllTime();
    render();
  }));

  function renderSidebar() {
    const s = state;
    // Session / leaderboard
    const meRow = s.leaderboard.find((p) => p.pid === s.you);
    const st = meRow?.stats;
    let html = '';
    if (st) {
      const winRate = st.handsPlayed ? Math.round((st.handsWon / st.handsPlayed) * 100) : 0;
      const vpip = st.handsPlayed ? Math.round((st.vpip / st.handsPlayed) * 100) : 0;
      html += `<h4>Your session</h4><div class="stat-grid">
        <div class="stat"><b class="${meRow.net >= 0 ? 'pos' : 'neg'}">${meRow.net >= 0 ? '+' : ''}${fmt(meRow.net)}</b><span>Net</span></div>
        <div class="stat"><b>${st.handsWon}/${st.handsPlayed}</b><span>Hands won</span></div>
        <div class="stat"><b>${winRate}%</b><span>Win rate</span></div>
        <div class="stat"><b>${fmt(st.biggestPot)}</b><span>Biggest pot</span></div>
        <div class="stat"><b>${vpip}%</b><span>VPIP</span></div>
        <div class="stat"><b>${st.showdownsWon}</b><span>Showdowns won</span></div></div>`;
    }
    html += `<h4>Leaderboard · ${s.handNumber} hands dealt</h4><table class="lb"><thead><tr><th>Player</th><th class="num">Chips</th><th class="num">Net</th><th class="num">Pots</th><th class="num">Buy-ins</th></tr></thead><tbody>`;
    for (const p of s.leaderboard) {
      const status = p.left ? 'left' : !p.connected ? 'offline' : p.seat === null ? 'watching' : p.sittingOut ? 'sitting out' : `seat ${p.seat + 1}`;
      const hostTools = s.isHost && p.pid !== s.you && !p.left
        ? ` <button class="kick" title="Make host" data-transfer="${p.pid}" data-name="${esc(p.name)}">👑</button><button class="kick" title="Remove" data-kick="${p.pid}" data-name="${esc(p.name)}">✕</button>` : '';
      html += `<tr><td>${p.pid === s.hostId ? '👑 ' : ''}${esc(p.name)}${hostTools}<div class="small-muted">${status} · won ${p.stats.handsWon}/${p.stats.handsPlayed}</div></td>
        <td class="num">${fmt(p.chips)}</td><td class="num ${p.net >= 0 ? 'pos' : 'neg'}">${p.net >= 0 ? '+' : ''}${fmt(p.net)}</td>
        <td class="num">${p.stats.potsWon}</td><td class="num">${p.buyIns}</td></tr>`;
    }
    html += '</tbody></table>';
    setHTML('#tab-players', html);

    // Hand history
    let hh = s.history.length ? '' : '<p class="small-muted">No hands played yet.</p>';
    for (const x of s.history) {
      hh += `<div class="hist"><div class="top"><span>Hand #${x.number}</span><span class="pos">Pot ${fmt(x.pot)}</span></div>
        <div>${x.board.length ? x.board.map((c) => cardHTML(c, 'xs')).join('') : '<span class="small-muted">No flop</span>'}</div>
        <div class="line">🏆 ${x.winners.map((w) => `<b>${esc(w.name)}</b> +${fmt(w.amount)}`).join(', ')}</div>
        ${x.hands.map((sh) => `<div class="line">${esc(sh.name)}: ${sh.hole.map((c) => cardHTML(c, 'xs')).join('')} ${esc(sh.hand)}</div>`).join('')}
        <div class="line">Players: ${x.players.map(esc).join(', ')}</div></div>`;
    }
    setHTML('#tab-history', hh);

    // Log
    const logEl = $('#tab-log');
    const lh = [...s.log].reverse().map((l) => `<div class="log-line ${l.kind}"><time>${new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>${esc(l.text)}</div>`).join('');
    setHTML('#tab-log', lh);
    if (s.log.length !== lastLogLen) { logEl.scrollTop = 0; lastLogLen = s.log.length; }

    // Chat
    const list = $('#chat-list');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    setHTML('#chat-list', s.chat.map((m) => `<div class="chat-msg"><b>${esc(m.name)}:</b> ${esc(m.text)}</div>`).join('') || '<p class="small-muted">Say hi 👋</p>');
    if (atBottom) list.scrollTop = list.scrollHeight;
    if (activeTab === 'chat') seenChat = s.chat.length;
    const unread = s.chat.length - seenChat;
    $('#chat-badge').textContent = unread;
    $('#chat-badge').classList.toggle('hidden', unread <= 0);
  }
  function setHTML(sel, html) {
    const el = $(sel);
    if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
  }

  // ───────── all-time results (saved on the server after every hand) ─────────
  async function loadAllTime() {
    setHTML('#tab-alltime', '<p class="small-muted">Loading…</p>');
    const res = await emit('sessions', {});
    if (!res.ok) return;
    const signed = (n) => `<span class="${n >= 0 ? 'pos' : 'neg'}">${n >= 0 ? '+' : ''}${fmt(n)}</span>`;
    let html = '<h4>All-time standings</h4>';
    if (!res.allTime.length) html += '<p class="small-muted">Results appear here after the first hand is played.</p>';
    else {
      html += '<table class="lb"><thead><tr><th>Player</th><th class="num">Nights</th><th class="num">Net</th><th class="num">Pots</th><th class="num">Best night</th></tr></thead><tbody>';
      res.allTime.forEach((p, i) => {
        html += `<tr><td>${i === 0 ? '🏆 ' : ''}${esc(p.name)}<div class="small-muted">won ${p.handsWon}/${p.handsPlayed} hands · biggest pot ${fmt(p.biggestPot)}</div></td>
          <td class="num">${p.nights}</td><td class="num">${signed(p.net)}</td><td class="num">${p.potsWon}</td><td class="num">${signed(p.bestNight)}</td></tr>`;
      });
      html += '</tbody></table>';
    }
    html += '<h4>Past nights</h4>';
    for (const s of res.sessions) {
      const d = new Date(s.startedAt);
      html += `<div class="hist"><div class="top"><span>${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</span><span class="small-muted">${s.hands} hands · blinds ${esc(s.blinds)}</span></div>
        ${s.players.map((p) => `<div class="line">${esc(p.name)}: ${signed(p.net)} · ${p.potsWon} pots${p.buyIns > 1 ? ` · ${p.buyIns} buy-ins` : ''}</div>`).join('')}</div>`;
    }
    setHTML('#tab-alltime', html);
  }

  $('#chat-form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('#chat-input').value.trim();
    if (!text) return;
    emit('chat', { text });
    $('#chat-input').value = '';
  };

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
