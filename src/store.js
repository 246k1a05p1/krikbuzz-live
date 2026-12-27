const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = path.join(__dirname, "..", "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");
const AUTH_SECRET = process.env.AUTH_SECRET || "dev-secret-change-in-prod";

const BUCKETS = ["0-5", "6-10", "11+"];
const MAX_LEGAL_BALLS_PER_INNINGS = 120; // 20 overs
const MAX_WICKETS_PER_INNINGS = 10;
const MAX_BALLS_PER_BOWLER = 24; // 4 overs in T20

const TEAM_ROSTERS = {
  IND: [
    "R. Sharma", "S. Gill", "V. Kohli", "S. Iyer", "K. Rahul",
    "H. Pandya", "R. Jadeja", "A. Patel", "J. Bumrah", "M. Shami", "M. Siraj"
  ],
  AUS: [
    "T. Head", "M. Marsh", "S. Smith", "M. Labuschagne", "G. Maxwell",
    "A. Carey", "P. Cummins", "M. Starc", "J. Hazlewood", "A. Zampa", "N. Lyon"
  ],
  ENG: [
    "Y. Jaiswal", "P. Salt", "J. Buttler", "H. Brook", "L. Livingstone",
    "S. Curran", "J. Archer", "M. Wood", "A. Rashid", "O. Stone", "R. Ahmed"
  ],
  CSK: [
    "R. Gaikwad", "D. Conway", "R. Ravindra", "S. Dube", "R. Jadeja",
    "M.S. Dhoni", "S. Curran", "R. Ashwin", "M. Pathirana", "K. Ahmed", "N. Ahmad"
  ],
  MI: [
    "R. Sharma", "I. Kishan", "S. Yadav", "T. Varma", "H. Pandya",
    "T. David", "R. Shepherd", "J. Bumrah", "T. Boult", "P. Chawla", "A. Madhwal"
  ],
  SA: [
    "Q. de Kock", "R. Rickelton", "A. Markram", "H. Klaasen", "D. Miller",
    "T. Stubbs", "M. Jansen", "K. Maharaj", "K. Rabada", "A. Nortje", "L. Ngidi"
  ],
  NZ: [
    "D. Conway", "R. Ravindra", "K. Williamson", "D. Mitchell", "G. Phillips",
    "T. Latham", "M. Santner", "M. Henry", "L. Ferguson", "T. Southee", "I. Sodhi"
  ]
};

function rosterForTeam(teamCode, fallbackLabel = "Team") {
  const code = String(teamCode || "").toUpperCase();
  if (TEAM_ROSTERS[code]) return [...TEAM_ROSTERS[code]];
  return Array.from({ length: 11 }, (_, i) => `${fallbackLabel} Player ${i + 1}`);
}

function createMatch(id, title, teams) {
  const battingTeam = teams?.[0] || "Team A";
  const bowlingTeam = teams?.[1] || "Team B";
  const roster = rosterForTeam(battingTeam, battingTeam);
  const bowlingRoster = rosterForTeam(bowlingTeam, bowlingTeam);
  return {
    id,
    title,
    teams: [...teams],
    initialTeams: [...teams],
    status: "live",
    result: null,
    currentInnings: 1,
    firstInningsSummary: null,
    target: null,
    balls: [],
    predictions: [],
    scoredOvers: {},
    chat: [],
    roster,
    bowlingRoster,
    currentOverBowler: null,
    activeBatters: roster.slice(0, 2),
    nextBatterIndex: 2,
    dismissedBatters: [],
    batters: {},
    bowlers: {}
  };
}

function bucketForRuns(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function bucketDistanceScore(predBucket, actualBucket) {
  const i = BUCKETS.indexOf(predBucket);
  const j = BUCKETS.indexOf(actualBucket);
  if (i === -1 || j === -1) return 0;
  const diff = Math.abs(i - j);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = stored.split(":");
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", AUTH_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

class Store {
  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.cleanupStaleTemp();
    this.state = this.loadOrSeed();
    this.ensureSeededMatches();
    this.persist();
  }

  cleanupStaleTemp() {
    const tmp = `${STORE_PATH}.tmp`;
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore locked temp file on startup
    }
  }

  loadOrSeed() {
    if (fs.existsSync(STORE_PATH)) {
      try {
        return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
      } catch {
        // fall through to seed
      }
    }

    const adminEmail = process.env.ADMIN_EMAIL || "admin@krikbuzz.local";
    const adminPassword = process.env.ADMIN_PASSWORD || "Admin@123";

    return {
      users: [
        {
          id: "u_admin",
          email: adminEmail.toLowerCase(),
          name: "Match Admin",
          role: "admin",
          passwordHash: hashPassword(adminPassword)
        }
      ],
      matches: {
        demo: createMatch("demo", "IND vs AUS — Live Demo T20", ["IND", "AUS"]),
        ind_eng: createMatch("ind_eng", "IND vs ENG — Night T20", ["IND", "ENG"]),
        csk_mi: createMatch("csk_mi", "CSK vs MI — Rivalry Clash", ["CSK", "MI"]),
        sa_nz: createMatch("sa_nz", "SA vs NZ — Tri-Series Live", ["SA", "NZ"])
      }
    };
  }

  ensureSeededMatches() {
    this.state.matches = this.state.matches || {};
    const defaults = {
      demo: createMatch("demo", "IND vs AUS — Live Demo T20", ["IND", "AUS"]),
      ind_eng: createMatch("ind_eng", "IND vs ENG — Night T20", ["IND", "ENG"]),
      csk_mi: createMatch("csk_mi", "CSK vs MI — Rivalry Clash", ["CSK", "MI"]),
      sa_nz: createMatch("sa_nz", "SA vs NZ — Tri-Series Live", ["SA", "NZ"])
    };
    for (const [id, fallback] of Object.entries(defaults)) {
      const match = this.state.matches[id];
      if (!match) {
        this.state.matches[id] = fallback;
      } else {
        match.initialTeams =
          Array.isArray(match.initialTeams) && match.initialTeams.length === 2
            ? match.initialTeams
            : [...fallback.teams];
        match.teams =
          Array.isArray(match.teams) && match.teams.length === 2
            ? match.teams
            : [...fallback.teams];
        match.roster =
          Array.isArray(match.roster) && match.roster.length >= 11
            ? match.roster
            : rosterForTeam(match.teams[0], match.teams[0]);
        match.bowlingRoster =
          Array.isArray(match.bowlingRoster) && match.bowlingRoster.length >= 11
            ? match.bowlingRoster
            : rosterForTeam(match.teams[1], match.teams[1]);
        match.currentOverBowler = match.currentOverBowler || null;
        match.dismissedBatters = Array.isArray(match.dismissedBatters)
          ? match.dismissedBatters
          : [];
        match.activeBatters =
          Array.isArray(match.activeBatters) && match.activeBatters.length === 2
            ? match.activeBatters
            : match.roster.slice(0, 2);
        match.nextBatterIndex = Number.isInteger(match.nextBatterIndex)
          ? match.nextBatterIndex
          : 2;
        match.batters = match.batters || {};
        match.bowlers = match.bowlers || {};
        match.status = match.status || "live";
        match.result = match.result ?? null;
        match.firstInningsSummary = match.firstInningsSummary ?? null;
        match.target = match.target ?? null;
      }
    }
  }

  swapTeamsForSecondInnings(match) {
    const [battingTeam, bowlingTeam] = match.teams || ["Team A", "Team B"];
    match.teams = [bowlingTeam, battingTeam];
    match.roster = rosterForTeam(match.teams[0], match.teams[0]);
    match.bowlingRoster = rosterForTeam(match.teams[1], match.teams[1]);
    match.currentOverBowler = null;
    match.activeBatters = match.roster.slice(0, 2);
    match.nextBatterIndex = 2;
    match.dismissedBatters = [];
    match.batters = {};
    match.bowlers = {};
    match.currentInnings = 2;
  }

  pickDefaultBowler(match) {
    const pool =
      Array.isArray(match.bowlingRoster) && match.bowlingRoster.length
        ? match.bowlingRoster.slice(-5)
        : rosterForTeam(match.teams?.[1], match.teams?.[1] || "Bowler").slice(-5);
    const eligible = pool.filter(
      (name) => (match.bowlers?.[name]?.balls || 0) < MAX_BALLS_PER_BOWLER
    );
    const candidates = eligible.length ? eligible : pool;
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  persist() {
    const tmp = `${STORE_PATH}.tmp`;
    const payload = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmp, payload);

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, STORE_PATH);
        return;
      } catch (err) {
        if (err && (err.code === "EPERM" || err.code === "EBUSY") && attempt < 4) {
          const waitUntil = Date.now() + 40 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // brief sync backoff for Windows/OneDrive file-lock release
          }
          continue;
        }
        try {
          fs.writeFileSync(STORE_PATH, payload);
        } catch {
          // keep in-memory state alive if disk write is temporarily blocked
        }
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
        return;
      }
    }
  }

  signup({ email, password, name }) {
    const normEmail = String(email || "").trim().toLowerCase();
    if (!normEmail || !password || !name) {
      return { error: "email, password, and name are required", status: 400 };
    }
    if (this.state.users.some((u) => u.email === normEmail)) {
      return { error: "Email already registered", status: 409 };
    }
    const user = {
      id: `u_${crypto.randomBytes(6).toString("hex")}`,
      email: normEmail,
      name: String(name).trim(),
      role: "fan",
      passwordHash: hashPassword(String(password))
    };
    this.state.users.push(user);
    this.persist();
    const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    return { token: signToken(safeUser), user: safeUser };
  }

  login({ email, password }) {
    const normEmail = String(email || "").trim().toLowerCase();
    const user = this.state.users.find((u) => u.email === normEmail);
    if (!user || !verifyPassword(String(password || ""), user.passwordHash)) {
      return { error: "Invalid credentials", status: 401 };
    }
    const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    return { token: signToken(safeUser), user: safeUser };
  }

  authenticate(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    return verifyToken(token);
  }

  listMatches() {
    return Object.values(this.state.matches).map((m) => ({
      id: m.id,
      title: m.title,
      teams: m.teams,
      battingTeam: m.teams?.[0],
      bowlingTeam: m.teams?.[1],
      bowlingRoster: m.bowlingRoster,
      status: m.status,
      result: m.result,
      firstInningsSummary: m.firstInningsSummary,
      target: m.target,
      scoreboard: this.computeScoreboard(m)
    }));
  }

  getMatch(matchId) {
    return this.state.matches[matchId] || null;
  }

  computeScoreboard(match) {
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;

    for (const b of match.balls) {
      if (b.innings !== match.currentInnings) continue;
      runs += b.runs + (b.extras || 0);
      if (b.wicket) wickets += 1;
      if (b.isLegal) legalBalls += 1;
    }

    const completedOvers = Math.floor(legalBalls / 6);
    const ballsInOver = legalBalls % 6;
    const oversText = `${completedOvers}.${ballsInOver}`;
    const runRate = legalBalls > 0 ? Number(((runs / legalBalls) * 6).toFixed(2)) : 0;
    const currentOver = completedOvers + 1;
    const runsNeeded =
      match.currentInnings === 2 && Number.isFinite(match.target)
        ? Math.max(0, match.target - runs)
        : null;
    const ballsRemaining =
      match.currentInnings === 2
        ? Math.max(0, MAX_LEGAL_BALLS_PER_INNINGS - legalBalls)
        : null;

    return {
      innings: match.currentInnings,
      battingTeam: match.teams?.[0] || "Team A",
      bowlingTeam: match.teams?.[1] || "Team B",
      runs,
      wickets,
      legalBalls,
      overs: oversText,
      currentOver,
      runRate,
      target: match.target,
      runsNeeded,
      ballsRemaining,
      result: match.result,
      firstInningsSummary: match.firstInningsSummary
    };
  }

  computeScorecard(match) {
    const activeNames = (match.activeBatters || []).slice(0, 2);
    const batting = activeNames.map((name, idx) => {
      const s = match.batters?.[name] || { runs: 0, balls: 0, out: false };
      const balls = s.balls || 0;
      const runs = s.runs || 0;
      return {
        name,
        runs,
        balls,
        strikeRate: balls > 0 ? Number(((runs / balls) * 100).toFixed(1)) : 0,
        onStrike: idx === 0
      };
    });

    const sb = this.computeScoreboard(match);
    const lockedBowler =
      match.currentOverBowler &&
      match.currentOverBowler.innings === match.currentInnings &&
      match.currentOverBowler.over === sb.currentOver
        ? match.currentOverBowler.bowler
        : null;

    const lastInningsBall = [...(match.balls || [])]
      .reverse()
      .find((b) => b.innings === match.currentInnings);

    const activeBowlerName =
      lockedBowler ||
      lastInningsBall?.bowler ||
      Object.keys(match.bowlers || {})[0] ||
      null;

    const bowling = activeBowlerName
      ? (() => {
          const s = match.bowlers?.[activeBowlerName] || { runs: 0, wickets: 0, balls: 0 };
          const balls = s.balls || 0;
          const overs = `${Math.floor(balls / 6)}.${balls % 6}`;
          const economy = balls > 0 ? Number(((s.runs / balls) * 6).toFixed(2)) : 0;
          return [
            {
              name: activeBowlerName,
              overs,
              balls,
              runs: s.runs || 0,
              wickets: s.wickets || 0,
              economy
            }
          ];
        })()
      : [];

    return { batting, bowling };
  }

  getBallsSince(matchId, sinceSeq = 0) {
    const match = this.getMatch(matchId);
    if (!match) return null;
    const seqNum = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
    return match.balls.filter((b) => b.seq > seqNum);
  }

  appendBall(matchId, ballInput, commentary) {
    const match = this.getMatch(matchId);
    if (!match) return null;

    if (match.status === "completed") {
      return {
        ball: match.balls[match.balls.length - 1] || null,
        scoreboard: this.computeScoreboard(match),
        scorecard: this.computeScorecard(match),
        completedOvers: []
      };
    }

    const prevSeq = match.balls.length ? match.balls[match.balls.length - 1].seq : 0;
    const seq = prevSeq + 1;

    match.roster =
      match.roster || rosterForTeam(match.teams?.[0], match.teams?.[0] || "Batter");
    match.bowlingRoster =
      match.bowlingRoster || rosterForTeam(match.teams?.[1], match.teams?.[1] || "Bowler");
    match.dismissedBatters = match.dismissedBatters || [];
    if (!Array.isArray(match.activeBatters) || match.activeBatters.length === 0) {
      match.activeBatters = match.roster.slice(0, 2);
    }

    const sb = this.computeScoreboard(match);
    const isLegal = ballInput.isLegal !== false;
    const runs = Number(ballInput.runs || 0);
    const extras = Number(ballInput.extras || 0);
    const wicket = Boolean(ballInput.wicket);
    const batter = ballInput.batter || match.activeBatters[0] || match.roster[0];
    const bowler = ballInput.bowler || this.pickDefaultBowler(match);

    match.currentOverBowler = {
      innings: match.currentInnings,
      over: sb.currentOver,
      bowler
    };

    const ball = {
      seq,
      matchId,
      innings: match.currentInnings,
      battingTeam: match.teams?.[0],
      bowlingTeam: match.teams?.[1],
      over: sb.currentOver,
      ballInOver: isLegal ? (sb.legalBalls % 6) + 1 : sb.legalBalls % 6,
      batter,
      bowler,
      runs,
      extras,
      isLegal,
      wicket,
      event: wicket ? "W" : extras ? `Wd+${runs}` : String(runs),
      commentary,
      timestamp: new Date().toISOString()
    };

    match.balls.push(ball);

    if (!match.batters[batter]) match.batters[batter] = { runs: 0, balls: 0, out: false };
    match.batters[batter].runs += runs;
    if (isLegal) match.batters[batter].balls += 1;

    if (wicket) {
      match.batters[batter].out = true;
      if (!match.dismissedBatters.includes(batter)) {
        match.dismissedBatters.push(batter);
      }

      let replacement = null;
      for (let i = match.nextBatterIndex; i < match.roster.length; i++) {
        const candidate = match.roster[i];
        if (!match.dismissedBatters.includes(candidate) && !match.activeBatters.includes(candidate)) {
          replacement = candidate;
          match.nextBatterIndex = i + 1;
          break;
        }
      }

      const slot = match.activeBatters.indexOf(batter);
      if (replacement) {
        if (slot !== -1) match.activeBatters[slot] = replacement;
        else match.activeBatters[0] = replacement;
        if (!match.batters[replacement]) {
          match.batters[replacement] = { runs: 0, balls: 0, out: false };
        }
      } else if (slot !== -1) {
        match.activeBatters.splice(slot, 1);
      }
    } else if (isLegal && runs % 2 === 1 && match.activeBatters.length === 2) {
      match.activeBatters = [match.activeBatters[1], match.activeBatters[0]];
    }

    if (!match.bowlers[bowler]) match.bowlers[bowler] = { runs: 0, wickets: 0, balls: 0 };
    match.bowlers[bowler].runs += runs + extras;
    if (isLegal) match.bowlers[bowler].balls += 1;
    if (wicket) match.bowlers[bowler].wickets += 1;

    const completedOvers = [];
    const updatedSb = this.computeScoreboard(match);
    const finishedOverNum = Math.floor(updatedSb.legalBalls / 6);
    for (let ov = 1; ov <= finishedOverNum; ov++) {
      const key = `${match.currentInnings}:${ov}`;
      if (!match.scoredOvers[key]) {
        const overRuns = match.balls
          .filter((b) => b.innings === match.currentInnings && b.over === ov)
          .reduce((acc, b) => acc + b.runs + (b.extras || 0), 0);
        const actualBucket = bucketForRuns(overRuns);
        match.scoredOvers[key] = { overRuns, actualBucket };

        for (const p of match.predictions) {
          if (p.innings === match.currentInnings && p.over === ov && !p.scored) {
            p.points = bucketDistanceScore(p.bucket, actualBucket);
            p.actualBucket = actualBucket;
            p.scored = true;
          }
        }
        completedOvers.push({ innings: match.currentInnings, over: ov, overRuns, actualBucket });
      }
    }

    const overCompleted = isLegal && updatedSb.legalBalls > 0 && updatedSb.legalBalls % 6 === 0;
    if (overCompleted) {
      match.currentOverBowler = null;
      if (match.activeBatters.length === 2) {
        match.activeBatters = [match.activeBatters[1], match.activeBatters[0]];
      }
    }

    if (match.currentInnings === 1) {
      const inningsEnded =
        updatedSb.wickets >= MAX_WICKETS_PER_INNINGS ||
        updatedSb.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS;
      if (inningsEnded) {
        match.firstInningsSummary = {
          battingTeam: match.teams?.[0],
          bowlingTeam: match.teams?.[1],
          runs: updatedSb.runs,
          wickets: updatedSb.wickets,
          overs: updatedSb.overs,
          reason:
            updatedSb.wickets >= MAX_WICKETS_PER_INNINGS
              ? "All out (10 wickets)"
              : "20 overs completed"
        };
        match.target = updatedSb.runs + 1;
        this.swapTeamsForSecondInnings(match);
      }
    } else {
      const chasingTeam = match.teams?.[0] || "Chasing Team";
      const defendingTeam = match.teams?.[1] || "Defending Team";
      if (match.target !== null && updatedSb.runs >= match.target) {
        const wicketsLeft = Math.max(0, MAX_WICKETS_PER_INNINGS - updatedSb.wickets);
        match.status = "completed";
        match.result = `${chasingTeam} won by ${wicketsLeft} wicket(s)`;
      } else if (
        updatedSb.wickets >= MAX_WICKETS_PER_INNINGS ||
        updatedSb.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS
      ) {
        match.status = "completed";
        if (match.target !== null && updatedSb.runs === match.target - 1) {
          match.result = "Match tied";
        } else {
          const margin = match.target !== null ? Math.max(1, match.target - 1 - updatedSb.runs) : 0;
          match.result = `${defendingTeam} won by ${margin} run(s)`;
        }
      }
    }

    this.persist();
    return {
      ball,
      scoreboard: this.computeScoreboard(match),
      scorecard: this.computeScorecard(match),
      completedOvers
    };
  }

  addPrediction(matchId, user, { innings, over, bucket }) {
    const match = this.getMatch(matchId);
    if (!match) return { error: "Match not found", status: 404 };
    if (!BUCKETS.includes(bucket)) {
      return { error: "bucket must be one of 0-5, 6-10, 11+", status: 400 };
    }

    const sb = this.computeScoreboard(match);
    const targetInnings = Number(innings || sb.innings);
    const targetOver = Number(over);

    if (!Number.isInteger(targetOver) || targetOver < 1) {
      return { error: "Valid over number required", status: 400 };
    }

    if (targetInnings === sb.innings && targetOver < sb.currentOver) {
      return { error: "Prediction window locked for this over", status: 409 };
    }

    const exists = match.predictions.find(
      (p) => p.userId === user.id && p.innings === targetInnings && p.over === targetOver
    );
    if (exists) {
      return { error: "Duplicate prediction for this over", status: 409 };
    }

    const pred = {
      id: `p_${crypto.randomBytes(4).toString("hex")}`,
      userId: user.id,
      userName: user.name,
      innings: targetInnings,
      over: targetOver,
      bucket,
      points: 0,
      scored: false,
      createdAt: new Date().toISOString()
    };

    match.predictions.push(pred);
    this.persist();
    return { prediction: pred };
  }

  getLeaderboard(matchId) {
    const match = this.getMatch(matchId);
    if (!match) return null;

    const map = new Map();
    for (const p of match.predictions) {
      if (!map.has(p.userId)) {
        map.set(p.userId, { userId: p.userId, name: p.userName, points: 0, predictionsCount: 0 });
      }
      const entry = map.get(p.userId);
      entry.points += p.points || 0;
      entry.predictionsCount += 1;
    }

    return Array.from(map.values()).sort((a, b) => b.points - a.points);
  }

  addChat(matchId, user, text) {
    const match = this.getMatch(matchId);
    if (!match) return null;
    const msg = {
      id: `c_${crypto.randomBytes(4).toString("hex")}`,
      userId: user.id,
      userName: user.name,
      text: String(text).trim(),
      timestamp: new Date().toISOString()
    };
    match.chat.push(msg);
    if (match.chat.length > 200) match.chat.shift();
    this.persist();
    return msg;
  }
}

module.exports = { Store, bucketForRuns };