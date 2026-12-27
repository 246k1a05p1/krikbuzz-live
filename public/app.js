const el = (id) => document.getElementById(id);

let matchesCache = [];
let currentMatchId = localStorage.getItem("kb_match_id") || "demo";
let token = localStorage.getItem("kb_token") || "";
let currentUser = (() => {
  try {
    return JSON.parse(localStorage.getItem("kb_user") || "null");
  } catch {
    return null;
  }
})();
let socket = null;
let wsGen = 0;
let lastSeqByMatch = {};
let recentBallsByMatch = {};
let reconnectTimer = null;

function seqKey(matchId) {
  return `kb_seq_${matchId}`;
}

function getLastSeq(matchId) {
  if (typeof lastSeqByMatch[matchId] === "number") return lastSeqByMatch[matchId];
  const saved = Number(localStorage.getItem(seqKey(matchId)) || "0");
  lastSeqByMatch[matchId] = Number.isFinite(saved) ? saved : 0;
  return lastSeqByMatch[matchId];
}

function setLastSeq(matchId, seq) {
  if (typeof seq !== "number" || Number.isNaN(seq)) return;
  const next = Math.max(getLastSeq(matchId), seq);
  lastSeqByMatch[matchId] = next;
  localStorage.setItem(seqKey(matchId), String(next));
}

function setConnStatus(text, state = "connecting") {
  const pill = el("conn-status") || el("ws-status");
  if (!pill) return;
  pill.textContent = text;
  pill.dataset.state = state;
}

function setAuth(nextToken, user) {
  token = nextToken || "";
  currentUser = user || null;
  if (token) localStorage.setItem("kb_token", token);
  else localStorage.removeItem("kb_token");
  if (currentUser) localStorage.setItem("kb_user", JSON.stringify(currentUser));
  else localStorage.removeItem("kb_user");
  renderAuthStatus();
}

function renderAuthStatus() {
  const status = el("auth-status");
  if (!status) return;
  status.textContent = currentUser
    ? `${currentUser.name} · ${currentUser.role}`
    : "Guest (sign in to predict/chat)";
}

function setActiveTab(tab) {
  const key =
    tab === "predict" || tab === "chat" || tab === "account" ? tab : "feed";

  document.querySelectorAll(".tabs .tab[data-tab]").forEach((btn) => {
    const active = btn.dataset.tab === key;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  ["feed", "predict", "chat", "account"].forEach((name) => {
    const panel = document.getElementById(`panel-${name}`);
    if (!panel) return;
    const active = name === key;
    panel.classList.toggle("active", active);
    panel.classList.toggle("hidden", !active);
    panel.style.display = active ? "" : "none";
  });
}

document.querySelectorAll(".tabs .tab[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
});

function renderMatchStrip() {
  const strip = el("match-strip");
  if (!strip) return;
  strip.innerHTML = matchesCache
    .map((m) => {
      const sb = m.scoreboard || {};
      const active = m.id === currentMatchId ? "active" : "";
      const sideInfo =
        sb.battingTeam && sb.bowlingTeam ? `${sb.battingTeam} v ${sb.bowlingTeam}` : "";
      return `
        <button type="button" class="match-card ${active}" data-match-id="${m.id}">
          <div class="match-card-title">${m.title}</div>
          <div class="match-card-score">${sb.runs ?? 0}/${sb.wickets ?? 0} (${sb.overs ?? "0.0"})</div>
          <div class="match-card-meta">Inn ${sb.innings ?? 1} · ${sideInfo} · CRR ${sb.runRate ?? 0}</div>
        </button>
      `;
    })
    .join("");

  strip.querySelectorAll(".match-card").forEach((btn) => {
    btn.addEventListener("click", () => selectMatch(btn.dataset.matchId));
  });
}

function renderScoreboard(sb, matchId = currentMatchId) {
  if (!sb) return;
  const match = matchesCache.find((m) => m.id === matchId);
  if (match) {
    match.scoreboard = sb;
    match.teams = [sb.battingTeam, sb.bowlingTeam];
    renderMatchStrip();
  }
  if (matchId !== currentMatchId) return;

  const matchup =
    sb.battingTeam && sb.bowlingTeam ? `${sb.battingTeam} bat vs ${sb.bowlingTeam} bowl · ` : "";
  const chase = sb.innings === 2 && sb.target != null ? ` · Target ${sb.target}` : "";
  const statusText = sb.result ? ` · ${sb.result}` : "";

  const board = el("scoreboard");
  if (board) {
    board.textContent =
      `${matchup}Innings ${sb.innings}: ${sb.runs}/${sb.wickets} (${sb.overs} ov) · CRR ${sb.runRate}${chase}${statusText}`;
  }
  const overInput = el("pred-form")?.over;
  if (overInput && !overInput.value) {
    overInput.value = sb.currentOver + 1;
  }
}

function renderScorecard(sc, matchId = currentMatchId) {
  if (!sc || matchId !== currentMatchId) return;
  const batting = (sc.batting || []).slice(0, 2);
  const bowling = (sc.bowling || []).slice(0, 1);

  const batBody = el("batting-body");
  if (batBody) {
    batBody.innerHTML = batting.length
      ? batting
          .map(
            (b) =>
              `<tr><td>${b.name}${b.onStrike ? " *" : ""}</td><td class="num">${b.runs}</td><td class="num">${b.balls}</td><td class="num">${b.strikeRate}</td></tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="muted">No batting stats yet</td></tr>`;
  }

  const bowlBody = el("bowling-body");
  if (bowlBody) {
    bowlBody.innerHTML = bowling.length
      ? bowling
          .map(
            (b) =>
              `<tr><td>${b.name}</td><td class="num">${b.overs}</td><td class="num">${b.runs}</td><td class="num">${b.wickets}</td><td class="num">${b.economy}</td></tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">No bowling stats yet</td></tr>`;
  }
}

function renderBallRow(b) {
  const row = document.createElement("div");
  row.className = "ball-row";
  const badgeClass = b.wicket ? "wicket" : b.runs >= 4 ? "boundary" : "";
  row.innerHTML = `
    <span class="badge ${badgeClass}">${b.event}</span>
    <span><strong>#${b.seq}</strong> [${b.over}.${b.ballInOver}] ${b.commentary}</span>
  `;
  return row;
}

function recordRecentBalls(matchId, balls, { reset = false } = {}) {
  const current = reset ? [] : [...(recentBallsByMatch[matchId] || [])];
  const bySeq = new Map(current.map((b) => [b.seq, b]));
  for (const b of balls || []) {
    if (!b || typeof b.seq !== "number") continue;
    bySeq.set(b.seq, b);
  }
  const merged = Array.from(bySeq.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-24);
  recentBallsByMatch[matchId] = merged;
  return merged;
}

function renderRecentBalls(matchId = currentMatchId) {
  const strip = el("recent-balls");
  if (!strip || matchId !== currentMatchId) return;
  const slice = (recentBallsByMatch[matchId] || []).slice(-12);
  strip.innerHTML = slice.length
    ? `<span class="recent-label">Previous:</span>` +
      slice
        .map((b) => {
          const cls = b.wicket ? "wicket" : b.runs >= 4 ? "boundary" : "";
          return `<span class="pill ${cls}" title="#${b.seq} [${b.over}.${b.ballInOver}] ${b.commentary || ""}">${b.event}</span>`;
        })
        .join("")
    : "";
}

function appendBalls(balls, matchId = currentMatchId, { resetRecent = false } = {}) {
  if (matchId !== currentMatchId || !Array.isArray(balls) || !balls.length) return;
  recordRecentBalls(matchId, balls, { reset: resetRecent });
  renderRecentBalls(matchId);

  const feed = el("ball-feed");
  if (!feed) return;
  const existing = new Set(
    Array.from(feed.querySelectorAll("[data-seq]")).map((n) => Number(n.dataset.seq))
  );
  for (const b of balls) {
    if (existing.has(b.seq)) continue;
    const row = renderBallRow(b);
    row.dataset.seq = String(b.seq);
    feed.prepend(row);
    setLastSeq(matchId, b.seq);
  }
  while (feed.children.length > 80) {
    feed.removeChild(feed.lastChild);
  }
}

function renderChat(messages, matchId = currentMatchId) {
  if (matchId !== currentMatchId) return;
  const box = el("chat-messages");
  if (!box) return;
  box.innerHTML = (messages || [])
    .map((m) => `<div class="chat-msg"><strong>${m.userName}:</strong> ${m.text}</div>`)
    .join("");
  box.scrollTop = box.scrollHeight;
}

function renderLeaderboard(rows, matchId = currentMatchId) {
  if (matchId !== currentMatchId) return;
  const body = el("leaderboard-body");
  if (!body) return;
  body.innerHTML = (rows || []).length
    ? rows
        .map(
          (r, i) =>
            `<tr><td>${i + 1}</td><td>${r.name}</td><td class="num">${r.points}</td><td class="num">${r.predictionsCount}</td></tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No predictions scored yet</td></tr>`;
}

async function fetchMatches() {
  const resp = await fetch("/api/matches", { cache: "no-store" });
  if (!resp.ok) throw new Error(`Matches HTTP ${resp.status}`);
  const data = await resp.json();
  matchesCache = data.matches || [];
  renderMatchStrip();
}

async function hydrateMatch(matchId) {
  const [scResp, ballsResp, lbResp] = await Promise.all([
    fetch(`/api/matches/${encodeURIComponent(matchId)}/scorecard`, { cache: "no-store" }),
    fetch(`/api/matches/${encodeURIComponent(matchId)}/balls?since=0`, { cache: "no-store" }),
    fetch(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`, { cache: "no-store" })
  ]);
  if (!scResp.ok) throw new Error(`Scorecard HTTP ${scResp.status}`);
  const scData = await scResp.json();
  const ballsData = ballsResp.ok ? await ballsResp.json() : { balls: [] };
  const lbData = lbResp.ok ? await lbResp.json() : { leaderboard: [] };

  if (matchId !== currentMatchId) return;
  renderScoreboard(scData.scoreboard, matchId);
  renderScorecard(scData.scorecard, matchId);

  const feed = el("ball-feed");
  if (feed) feed.innerHTML = "";
  appendBalls(ballsData.balls || [], matchId, { resetRecent: true });
  renderLeaderboard(lbData.leaderboard, matchId);
}

function connectSocket(matchId) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    socket.onopen = null;
    socket.onerror = null;
    socket.onclose = null;
    socket.close();
    socket = null;
  }

  const gen = ++wsGen;
  setConnStatus("Connecting...", "connecting");

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const since = getLastSeq(matchId);
  const ws = new WebSocket(
    `${proto}://${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`
  );
  socket = ws;

  ws.onopen = () => {
    if (gen !== wsGen || matchId !== currentMatchId) return;
    setConnStatus("Live", "live");
  };

  ws.onmessage = (ev) => {
    if (gen !== wsGen || matchId !== currentMatchId) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.matchId && msg.matchId !== currentMatchId) return;

    if (msg.type === "replay") {
      setConnStatus("Live", "live");
      renderScoreboard(msg.scoreboard, matchId);
      renderScorecard(msg.scorecard, matchId);
      appendBalls(msg.balls || [], matchId);
      renderChat(msg.chat || [], matchId);
      renderLeaderboard(msg.leaderboard || [], matchId);
    } else if (msg.type === "ball") {
      setConnStatus("Live", "live");
      renderScoreboard(msg.scoreboard, matchId);
      renderScorecard(msg.scorecard, matchId);
      appendBalls([msg.ball], matchId);
      fetch(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && renderLeaderboard(d.leaderboard, matchId))
        .catch(() => {});
    } else if (msg.type === "chat") {
      const box = el("chat-messages");
      if (!box) return;
      const div = document.createElement("div");
      div.className = "chat-msg";
      div.innerHTML = `<strong>${msg.message.userName}:</strong> ${msg.message.text}`;
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }
  };

  ws.onerror = () => {
    if (gen !== wsGen || matchId !== currentMatchId) return;
    setConnStatus("Reconnecting...", "error");
  };

  ws.onclose = () => {
    if (gen !== wsGen || matchId !== currentMatchId) return;
    setConnStatus("Reconnecting...", "error");
    reconnectTimer = setTimeout(() => connectSocket(matchId), 2000);
  };
}

async function selectMatch(matchId) {
  currentMatchId = matchId;
  localStorage.setItem("kb_match_id", matchId);
  renderMatchStrip();
  renderRecentBalls(matchId);
  connectSocket(matchId);
  try {
    await hydrateMatch(matchId);
  } catch (err) {
    console.error("Hydrate failed:", err);
    if (el("scoreboard")) {
      el("scoreboard").textContent = "Unable to load match data — retrying via WebSocket...";
    }
  }
}

el("tab-feed")?.addEventListener("click", () => setActiveTab("feed"));
el("tab-predict")?.addEventListener("click", () => setActiveTab("predict"));
el("tab-chat")?.addEventListener("click", () => setActiveTab("chat"));

el("test-replay")?.addEventListener("click", async () => {
  try {
    await hydrateMatch(currentMatchId);
    connectSocket(currentMatchId);
  } catch (err) {
    console.error("Replay check failed:", err);
  }
});

el("auth-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const mode = e.submitter?.dataset?.mode || "login";
  const url = mode === "signup" ? "/api/auth/signup" : "/api/auth/login";
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: fd.get("email"),
      password: fd.get("password"),
      name: fd.get("name") || "Fan"
    })
  });
  const data = await resp.json();
  if (!resp.ok) {
    if (el("auth-msg")) el("auth-msg").textContent = data.error || "Auth failed";
    return;
  }
  setAuth(data.token, data.user);
  if (el("auth-msg")) el("auth-msg").textContent = `Signed in as ${data.user.name}`;
});

el("pred-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!token) {
    if (el("pred-msg")) el("pred-msg").textContent = "Sign in on the Account tab first.";
    return;
  }
  const fd = new FormData(e.target);
  const resp = await fetch(`/api/matches/${encodeURIComponent(currentMatchId)}/predictions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      over: Number(fd.get("over")),
      bucket: fd.get("bucket")
    })
  });
  const data = await resp.json();
  if (el("pred-msg")) {
    el("pred-msg").textContent = resp.ok
      ? `Predicted ${data.prediction.bucket} for over ${data.prediction.over}`
      : data.error;
  }
});

el("chat-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!token) {
    if (el("chat-msg")) el("chat-msg").textContent = "Sign in on the Account tab first.";
    return;
  }
  const input = e.target.text;
  const text = input.value.trim();
  if (!text) return;
  const resp = await fetch(`/api/matches/${encodeURIComponent(currentMatchId)}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ text })
  });
  const data = await resp.json();
  if (!resp.ok) {
    if (el("chat-msg")) el("chat-msg").textContent = data.error || "Chat failed";
    return;
  }
  if (el("chat-msg")) el("chat-msg").textContent = "";
  input.value = "";
});

el("ask-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = e.target.question.value.trim();
  if (!q) return;
  const resp = await fetch(`/api/matches/${encodeURIComponent(currentMatchId)}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: q })
  });
  const data = await resp.json();
  if (el("ask-answer")) el("ask-answer").textContent = data.answer || "No answer.";
});

(async function init() {
  renderAuthStatus();
  setConnStatus("Connecting...", "connecting");
  try {
    await fetchMatches();
  } catch (err) {
    console.error("Match list failed:", err);
  }
  if (!matchesCache.some((m) => m.id === currentMatchId) && matchesCache[0]) {
    currentMatchId = matchesCache[0].id;
  }
  await selectMatch(currentMatchId);
})();
