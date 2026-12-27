const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocketServer } = require("ws");
const { Store } = require("./store");

const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

const app = express();
app.use(express.json());
app.get("/favicon.ico", (_req, res) => res.status(204).end());
app.use(express.static(path.join(__dirname, "..", "public")));

const store = new Store();

function requireAuth(req, res, next) {
  const user = store.authenticate(req.headers.authorization);
  if (!user) return res.status(401).json({ error: "Unauthorized" });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin role required" });
  }
  next();
}

const chatBuckets = new Map();
function checkChatRateLimit(userId) {
  const now = Date.now();
  const windowMs = 10_000;
  const timestamps = (chatBuckets.get(userId) || []).filter((t) => now - t < windowMs);
  if (timestamps.length >= 5) {
    chatBuckets.set(userId, timestamps);
    return false;
  }
  timestamps.push(now);
  chatBuckets.set(userId, timestamps);
  return true;
}

const BANNED_WORDS = ["idiot", "stupid", "moron", "trash", "kill", "slur"];

async function moderateChat(text) {
  const lower = String(text || "").toLowerCase();
  if (BANNED_WORDS.some((w) => lower.includes(w))) {
    return { allowed: false, reason: "Message flagged by moderation" };
  }
  if (!GEMINI_API_KEY) return { allowed: true };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Reply ONLY SAFE or ABUSE for this sports chat message: ${JSON.stringify(text)}`
                }
              ]
            }
          ]
        })
      }
    );
    clearTimeout(timer);
    if (!resp.ok) return { allowed: true };
    const data = await resp.json();
    const out = data?.candidates?.[0]?.content?.parts?.[0]?.text || "SAFE";
    if (out.toUpperCase().includes("ABUSE")) {
      return { allowed: false, reason: "Message flagged by AI moderation" };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

function fallbackCommentary(ball) {
  if (ball.wicket) {
    return `WICKET! ${ball.bowler} removes ${ball.batter} in over ${ball.over}.`;
  }
  if (ball.extras) {
    return `Wide delivery by ${ball.bowler}, ${ball.extras} extra run(s) added.`;
  }
  if (ball.runs === 6) {
    return `Massive six! ${ball.batter} launches ${ball.bowler} into the stands.`;
  }
  if (ball.runs === 4) {
    return `Cracking boundary by ${ball.batter} off ${ball.bowler}.`;
  }
  return `${ball.bowler} to ${ball.batter}, ${ball.runs} run(s) in over ${ball.over}.`;
}

async function generateCommentary(ball) {
  const fallback = fallbackCommentary(ball);
  if (!GEMINI_API_KEY) return fallback;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Write ONE short cricket commentary line using ONLY these facts: batter=${ball.batter}, bowler=${ball.bowler}, runs=${ball.runs}, extras=${ball.extras}, wicket=${ball.wicket}, over=${ball.over}. No invented stats.`
                }
              ]
            }
          ]
        })
      }
    );
    clearTimeout(timer);
    if (!resp.ok) return fallback;
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return text ? text.split("\n")[0] : fallback;
  } catch {
    return fallback;
  }
}

function answerFromStoredData(match, question) {
  const q = String(question || "").toLowerCase();
  const sb = store.computeScoreboard(match);

  if (q.includes("top scorer") || q.includes("most runs") || q.includes("leading run")) {
    const entries = Object.entries(match.batters);
    if (!entries.length) return "No batting data has been recorded in this match yet.";
    entries.sort((a, b) => b[1].runs - a[1].runs);
    const [name, stats] = entries[0];
    return `Top scorer in the current innings is ${name} with ${stats.runs} runs off ${stats.balls} legal balls.`;
  }

  if (q.includes("score") || q.includes("run rate") || q.includes("overs")) {
    return `Current score is ${sb.runs}/${sb.wickets} in ${sb.overs} overs (CRR ${sb.runRate}).`;
  }

  if (q.includes("wicket") || q.includes("bowler")) {
    const entries = Object.entries(match.bowlers);
    if (!entries.length) return "No bowling data has been recorded in this match yet.";
    entries.sort((a, b) => b[1].wickets - a[1].wickets);
    const [name, stats] = entries[0];
    return `Most wickets in the current innings: ${name} (${stats.wickets} wickets, ${stats.runs} runs conceded).`;
  }

  return "I can only answer questions grounded in the stored match scorecard, batters, and bowlers. That detail is not available in the match data.";
}

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/auth/signup", (req, res) => {
  const result = store.signup(req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json({ token: result.token, user: result.user });
});

app.post("/api/auth/login", (req, res) => {
  const result = store.login(req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ token: result.token, user: result.user });
});

app.get("/api/matches", (_req, res) => {
  res.json({ matches: store.listMatches() });
});

app.get("/api/matches/:id/scorecard", (req, res) => {
  const match = store.getMatch(req.params.id);
  if (!match) return res.status(404).json({ error: "Match not found" });
  res.json({
    matchId: match.id,
    scoreboard: store.computeScoreboard(match),
    scorecard: store.computeScorecard(match)
  });
});

app.get("/api/matches/:id/balls", (req, res) => {
  const balls = store.getBallsSince(req.params.id, req.query.since ?? 0);
  if (!balls) return res.status(404).json({ error: "Match not found" });
  res.json({ matchId: req.params.id, balls });
});

app.post("/api/matches/:id/predictions", requireAuth, (req, res) => {
  const result = store.addPrediction(req.params.id, req.user, req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json({ prediction: result.prediction });
});

app.get("/api/matches/:id/leaderboard", (req, res) => {
  const leaderboard = store.getLeaderboard(req.params.id);
  if (!leaderboard) return res.status(404).json({ error: "Match not found" });
  res.json({ leaderboard });
});

app.post("/api/matches/:id/chat", requireAuth, async (req, res) => {
  const match = store.getMatch(req.params.id);
  if (!match) return res.status(404).json({ error: "Match not found" });

  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "text is required" });

  if (!checkChatRateLimit(req.user.id)) {
    return res.status(429).json({ error: "Rate limit exceeded (max 5 messages per 10s)" });
  }

  const mod = await moderateChat(text);
  if (!mod.allowed) {
    return res.status(422).json({ error: mod.reason });
  }

  const message = store.addChat(req.params.id, req.user, text);
  broadcast(req.params.id, { type: "chat", matchId: req.params.id, message });
  res.status(201).json({ message });
});

app.post("/api/matches/:id/ask", (req, res) => {
  const match = store.getMatch(req.params.id);
  if (!match) return res.status(404).json({ error: "Match not found" });
  const question = String(req.body?.question || "").trim();
  if (!question) return res.status(400).json({ error: "question is required" });
  const answer = answerFromStoredData(match, question);
  res.json({ answer });
});

app.post("/api/matches/:id/simulate", requireAuth, requireAdmin, async (req, res) => {
  const match = store.getMatch(req.params.id);
  if (!match) return res.status(404).json({ error: "Match not found" });
  const prevInnings = store.computeScoreboard(match).innings;
  const ballInput = req.body?.ball || randomDeliveryForMatch(req.params.id, match);
  const striker = ballInput.batter || match.activeBatters?.[0] || "Batter 1";
  const commentary = await generateCommentary({
    ...ballInput,
    batter: striker,
    over: store.computeScoreboard(match).currentOver
  });
  const out = store.appendBall(req.params.id, ballInput, commentary);
  if (out && out.scoreboard.innings !== prevInnings) {
    bowlingSpells.delete(req.params.id);
  }
  broadcastBall(req.params.id, out);
  res.json({ matchId: req.params.id, ...out });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const clientsByMatch = new Map();

function broadcast(matchId, payload) {
  const set = clientsByMatch.get(matchId);
  if (!set) return;
  const raw = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) ws.send(raw);
  }
}

function broadcastBall(matchId, { ball, scoreboard, scorecard, completedOvers }) {
  broadcast(matchId, {
    type: "ball",
    matchId,
    seq: ball.seq,
    ball,
    scoreboard,
    scorecard,
    completedOvers
  });
}

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const matchId = url.searchParams.get("matchId") || "demo";
  const sinceSeq = Number(url.searchParams.get("since") || 0);

  if (!store.getMatch(matchId)) {
    ws.close(1008, "Match not found");
    return;
  }

  if (!clientsByMatch.has(matchId)) clientsByMatch.set(matchId, new Set());
  clientsByMatch.get(matchId).add(ws);

  const missed = store.getBallsSince(matchId, sinceSeq);
  const match = store.getMatch(matchId);
  const scoreboard = store.computeScoreboard(match);
  const scorecard = store.computeScorecard(match);

  ws.send(
    JSON.stringify({
      type: "replay",
      matchId,
      balls: missed,
      scoreboard,
      scorecard,
      chat: match.chat.slice(-30),
      leaderboard: store.getLeaderboard(matchId)
    })
  );

  ws.on("close", () => {
    clientsByMatch.get(matchId)?.delete(ws);
  });
});

const TEAM_BOWLERS = {
  IND: ["J. Bumrah", "M. Shami", "M. Siraj", "R. Jadeja", "A. Patel"],
  AUS: ["M. Starc", "P. Cummins", "J. Hazlewood", "A. Zampa", "N. Lyon"],
  ENG: ["J. Archer", "M. Wood", "A. Rashid", "S. Curran", "O. Stone"],
  CSK: ["M. Pathirana", "R. Jadeja", "R. Ashwin", "S. Curran", "K. Ahmed"],
  MI: ["J. Bumrah", "T. Boult", "H. Pandya", "P. Chawla", "A. Madhwal"],
  SA: ["K. Rabada", "A. Nortje", "M. Jansen", "K. Maharaj", "L. Ngidi"],
  NZ: ["M. Henry", "L. Ferguson", "T. Southee", "M. Santner", "I. Sodhi"]
};

const BOWLER_ROSTERS = {
  demo: ["M. Starc", "P. Cummins", "J. Hazlewood", "A. Zampa", "N. Lyon"],
  ind_eng: ["J. Archer", "M. Wood", "A. Rashid", "S. Curran", "O. Stone"],
  csk_mi: ["J. Bumrah", "T. Boult", "H. Pandya", "P. Chawla", "A. Madhwal"],
  sa_nz: ["K. Rabada", "A. Nortje", "M. Jansen", "K. Maharaj", "L. Ngidi"]
};

const MAX_BALLS_PER_BOWLER = 24;
const bowlingSpells = new Map();

function pickBowlerForOver(matchId, match, previousBowler) {
  const bowlingTeam = String(match?.teams?.[1] || "").toUpperCase();
  const rosterPool =
    Array.isArray(match?.bowlingRoster) && match.bowlingRoster.length
      ? match.bowlingRoster.slice(-5)
      : null;
  const pool =
    (TEAM_BOWLERS[bowlingTeam] && TEAM_BOWLERS[bowlingTeam].length
      ? TEAM_BOWLERS[bowlingTeam]
      : rosterPool || BOWLER_ROSTERS[matchId]) || BOWLER_ROSTERS.demo;

  const underQuota = pool.filter(
    (name) => (match?.bowlers?.[name]?.balls || 0) < MAX_BALLS_PER_BOWLER
  );
  const eligible = underQuota.length ? underQuota : pool;
  const nonConsecutive = eligible.filter((name) => name !== previousBowler);
  const candidates = nonConsecutive.length ? nonConsecutive : eligible;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function getActiveBowler(matchId, match, sb) {
  const locked = match?.currentOverBowler;
  if (
    locked &&
    locked.innings === sb.innings &&
    locked.over === sb.currentOver &&
    locked.bowler
  ) {
    bowlingSpells.set(matchId, {
      innings: sb.innings,
      over: sb.currentOver,
      bowler: locked.bowler
    });
    return locked.bowler;
  }

  const prevSpell = bowlingSpells.get(matchId);
  const previousBowler =
    prevSpell && prevSpell.innings === sb.innings ? prevSpell.bowler : null;
  const bowler = pickBowlerForOver(matchId, match, previousBowler);

  bowlingSpells.set(matchId, {
    innings: sb.innings,
    over: sb.currentOver,
    bowler
  });
  match.currentOverBowler = {
    innings: sb.innings,
    over: sb.currentOver,
    bowler
  };
  return bowler;
}

function randomDeliveryForMatch(matchId, match) {
  const sb = store.computeScoreboard(match);
  const batter = match?.activeBatters?.[0] || "Batter 1";
  const bowler = getActiveBowler(matchId, match, sb);
  const r = Math.random();

  if (r < 0.06) {
    return { batter, bowler, runs: 0, extras: 1, isLegal: false, wicket: false };
  }
  if (r < 0.14) return { batter, bowler, runs: 0, extras: 0, isLegal: true, wicket: true };
  if (r < 0.28) return { batter, bowler, runs: 6, extras: 0, isLegal: true, wicket: false };
  if (r < 0.48) return { batter, bowler, runs: 4, extras: 0, isLegal: true, wicket: false };
  const runs = [0, 1, 2, 3][Math.floor(Math.random() * 4)];
  return { batter, bowler, runs, extras: 0, isLegal: true, wicket: false };
}

let simRunning = false;
setInterval(async () => {
  if (simRunning) return;
  simRunning = true;
  try {
    const matchIds = Object.keys(store.state.matches);
    for (const matchId of matchIds) {
      const match = store.getMatch(matchId);
      if (!match || match.status === "completed") continue;
      const sb = store.computeScoreboard(match);
      const prevInnings = sb.innings;
      const input = randomDeliveryForMatch(matchId, match);
      const commentary = await generateCommentary({ ...input, over: sb.currentOver });
      const out = store.appendBall(matchId, input, commentary);
      if (out) {
        if (out.scoreboard.innings !== prevInnings) {
          bowlingSpells.delete(matchId);
        }
        broadcastBall(matchId, out);
      }
    }
  } catch (err) {
    console.error("Simulator tick error:", err);
  } finally {
    simRunning = false;
  }
}, 3000);

server.listen(PORT, () => {
  console.log(`Krikbuzz Live running on http://localhost:${PORT}`);
});