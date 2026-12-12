# ♠ Poker Night: private real-time Texas Hold'em

A small, self-hosted No-Limit Texas Hold'em table for you and up to **7 friends (8 seats)**.
The server is the **dealer**: it shuffles, deals, runs a shot clock for every decision,
enforces the rules, splits pots (including side pots) and tracks the whole session.

Play chips only. No real money.

## Quick start

```bash
npm install
npm start            # → http://localhost:3000
npm test             # engine + end-to-end tests
```

1. Open http://localhost:3000, enter your name, pick blinds / buy-in / turn timer → **Create table**.
2. The invite link (`http://<host>/?room=ABC123`) is copied. Send it to friends.
3. Friends open the link, type a name, **Join**. They are seated automatically.
4. Host presses **▶ Start game**. Hands are dealt back-to-back until the host pauses.

Keyboard: **F** fold · **C** check/call · **R** bet/raise.

## Letting friends join from anywhere

### Free: Render + Neon (\$0, no credit card)

> Why not Vercel/Netlify? They run short-lived functions. A poker table needs a server that stays up,
> keeps WebSocket connections open and runs the shot clock, so they can't host it.

**1. Free database (Neon), keeps your results**
1. Sign up at https://neon.tech → *Create project* (any name, region US West).
2. Copy the **connection string** (`postgresql://…neon.tech/neondb?sslmode=require`).

**2. Put the code on GitHub**
```bash
cd poker-night
git init && git add -A && git commit -m "Poker Night"   # already done if you see a commit
# create an empty repo on github.com (private is fine), then:
git remote add origin https://github.com/<you>/poker-night.git
git push -u origin main
```

**3. Deploy on Render**
1. Sign up at https://render.com with GitHub.
2. *New* → *Blueprint* → pick your `poker-night` repo (it reads `render.yaml`).
3. When asked, enter `TABLE_PASSWORD` (your group's password) and `DATABASE_URL` (the Neon string).
4. Wait for the deploy → your site is `https://poker-night-xxxx.onrender.com`.

**Free-tier behaviour to know**
- The server **sleeps after 15 min with nobody connected**. The first person on game night waits ~30-60s while it wakes up. Open the link 1 minute before you start.
- While people are playing, the live connections keep it awake for your whole 2-hour session.
- Neon also sleeps when idle and wakes automatically; your results are safe there.
- Every push to GitHub redeploys automatically (do it outside game night).

### Paid alternative: Fly.io

**Fly.io** (always the same link, saved results, sleeps when idle, usually under \$1/month at ~8 h of play a month).

```bash
brew install flyctl
fly auth signup                 # or: fly auth login (needs a card on file)
# edit fly.toml: set `app = "<something-unique>"`
fly launch --no-deploy --copy-config
fly volumes create poker_data --size 1 --region sjc
fly secrets set TABLE_PASSWORD='pick-something'
fly deploy
```
Your site is `https://<app>.fly.dev`. Post the URL + password in your group chat.
Re-deploy after code changes with `fly deploy` (do it outside game night, since a deploy ends live hands; results are saved first).

Other options:

| Option | Command / steps | Notes |
|---|---|---|
| Same Wi-Fi | Share `http://<your-LAN-IP>:3000/?room=…` | `ipconfig getifaddr en0` on macOS |
| Quick tunnel (free) | `npx cloudflared tunnel --url http://localhost:3000` | New random URL each time; your laptop must stay on |
| Railway / Render | Deploy as a Node web service with a persistent disk mounted at `DATA_DIR` | Single instance only (state is in memory) |

## Security & data (kept deliberately simple)

- **Table password:** set `TABLE_PASSWORD` to require one shared password for creating or joining tables. Brute-forcing is slowed by disconnecting after 5 wrong tries. Each player then gets a secret per-player token, so refreshes/reconnects don't ask again.
- **Saved results:** after every hand the night is written to `DATA_DIR/sessions/<date>_<room>.json` (players, net, stats, full hand history; no tokens, no passwords). The **All-time** tab shows standings across every night and a list of past nights. Back up = copy that folder.
- **What's not persisted:** a hand in progress. If the server restarts mid-hand, that hand is lost (all earlier results are safe).

## What the dealer handles

- **Dealing:** crypto-secure Fisher-Yates shuffle, burn cards, flop/turn/river; the button rotates; heads-up blind rules.
- **Betting rules:** no-limit, min-raise = last full raise, short all-ins do **not** reopen raising, uncalled bets returned.
- **Side pots:** layered per all-in amount; split pots with odd chip to the first winner left of the button.
- **Shot clock:** per-turn timer (default 30s). On timeout it checks if it can, otherwise folds. Two timeouts in a row → auto sit-out.
- **All-in run-outs:** cards are turned face up and the board is dealt out street by street.
- **Session tracking:** chips, net +/- vs. buy-ins, rebuys, hands won/played, pots won, biggest pot, VPIP, showdowns won, plus hand history (board, winners, shown hands) and a running dealer log.
- **Table management:** host can start/pause, change blinds/buy-in/timer (applies next hand), kick players, hand over host. Players can sit out/in, rebuy when busted, leave, and spectate if all 8 seats are taken.
- **Reconnects:** every player gets a secret token (stored in their browser). Refreshing or dropping Wi-Fi puts you back in your seat with your chips. Your timer keeps running while you're gone.
- **Chat.**

## Architecture

```
public/            static client (vanilla JS, no build step)
  index.html  style.css  app.js
server/
  index.js         Express + Socket.IO: rooms, invite codes, password, tokens, broadcasting
  game.js          Table state machine (the dealer): seats, betting, timers, pots, stats
  store.js         JSON-file persistence of game nights + all-time standings
  handEval.js      7-card hand evaluator
  deck.js          crypto shuffle
tests/
  engine.test.js       rules, side pots, timers, privacy, 600-hand random test (chip conservation)
  integration.test.js  real server + 4 socket clients: invite, play, reconnect, chat, no card leaks
```

**Design principles**
- **Server-authoritative.** Clients only send intents (`fold`, `call`, `raise 120`). All validation happens on the server.
- **No card leaks.** Each socket gets its *own* personalized snapshot. Opponents' hole cards never leave the server until showdown. The deck is never sent.
- **Full-state sync.** Every change pushes a complete snapshot (a few KB). Simple, self-healing after reconnects, and plenty fast for 8 players.
- **In-memory live state, files for results.** The live table lives in RAM; finished hands are saved to disk. No database to run or pay for.

## Next steps only if it grows

- Personal logins (e.g. Google sign-in) if the group grows past people you know.
- SQLite/Postgres instead of JSON files once there are thousands of nights.
- Redis adapter + sticky sessions to run multiple server instances.
- Time bank, straddles, run-it-twice, tournament blind levels.
