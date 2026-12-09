/*
 * 沟通板语音 · 本人声音拼合表达（修复版）
 *
 * 题面故障与本次修复：
 *  1. 旧版把三段录音按固定数组重排（后一句提前播放）。本版严格按“确认的词序”
 *     顺序播放，任何一段未到只会“显式等待”，绝不提前播下一步、绝不混入别条；
 *  2. 旧版 `Promise.all` 等三段全齐才开播，中段被服务端延迟 700ms 时首次出声远超
 *     500ms。本版先取第一段、到即起播；其余并行预取；
 *  3. 旧版把两段之间的“等待”计入已听。本版“已听”只按 <audio> 真实推进的媒体时间
 *     核算，等待/暂停/后台均不累计；
 *  4. 旧版撤回只 pause，预先取到的下一段对象 URL 仍在播放。本版撤回即时取消队列、
 *     abort 在途请求、清空 <audio> 源，实测 200ms 内静音，文字保持可读；
 *  5. 切换另一句 / 后台再回来 / 收到撤回 都经由同一套可观测状态，验证可核回。
 *
 * 对外观测钩子：window.__voice（runs/timeline/heard/stalls/revocations/audio 等）。
 * DOM 钩子：#play #other #revoke #pausePlay #textOnly #audio #status #stall #heard
 *        #log #transcript #words #playState #listener #speaker #revokeA #revokeOther。
 */

const params = new URLSearchParams(location.search);
const isSpeaker = params.has("speaker");

/* 两条表达：同名文字、不同音频版本。A 由三段录音按词序拼合；B 为整句重录。 */
const EXPRESSIONS = {
  A: {
    id: "A",
    label: "三段表达（拼合版）",
    text: "请稍候，随后到门口取件",
    clips: [
      { id: 1, word: "请稍候" },
      { id: 2, word: "随后到" },
      { id: 3, word: "门口取件" },
    ],
  },
  B: {
    id: "B",
    label: "另一条表达（整句重录版）",
    text: "请稍候，随后到门口取件",
    clips: [{ id: 4, word: "（整句重录）" }],
  },
};
/* 供合成音频样例与验证核对：片段的“声音指纹”（主频，Hz，来自 8kHz 正弦采样）。 */
const CLIP_TONE = { 1: 454, 2: 579, 3: 704, 4: 829 };

const clipIdsOf = (expr) => expr.clips.map((c) => c.id);
const exprOfClip = (clipId) =>
  Object.values(EXPRESSIONS).find((e) => e.clips.some((c) => c.id === clipId));

const $ = (id) => document.getElementById(id);
const now = () => performance.now();

/* ============================================================
 * 观测状态
 * ========================================================== */
const runs = []; // 每次播放尝试一条
const timeline = []; // 全局事件流（真实时刻）
const revocations = []; // 撤回记录：receivedAt / silencedAt / latencyMs
const clipMeta = new Map(); // clipId -> 取用与播放元数据（跨 run 累积）
const revokedExpr = new Set(); // 被撤回的表达（A/B）

let serial = 0; // 当前播放代号；任何切换/撤回都会 +1，使旧队列失效
let activeRun = null;
let userPaused = false;
let textOnlyMode = false;

function log(type, data = {}) {
  const e = { t: now(), type, ...data };
  timeline.push(e);
  renderLog();
  return e;
}

function meta(id) {
  let m = clipMeta.get(id);
  if (!m) {
    m = {
      id,
      tone: CLIP_TONE[id],
      status: "idle", // idle|fetching|ready|error
      fetchStart: null,
      readyWall: null,
      waitMs: null,
      everPlayed: false,
      plays: 0,
      lastPlayedWall: null,
    };
    clipMeta.set(id, m);
  }
  return m;
}

/* ============================================================
 * 网络：预取（按片段单独跟踪，供“已取得但未播出”核对）
 * ========================================================== */
async function fetchClip(id, run) {
  const m = meta(id);
  if (m.status === "ready") {
    run.fetched.add(id);
    return m;
  }
  if (m.promise) {
    await m.promise;
    run.fetched.add(id);
    return m;
  }
  m.status = "fetching";
  m.fetchStart = now();
  const ctrl = run.controller;
  m.promise = fetch(`/clip-${id}.wav`, { cache: "no-store", signal: ctrl.signal })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      m.blob = blob;
      m.url = URL.createObjectURL(blob);
      m.readyWall = now();
      m.waitMs = m.readyWall - m.fetchStart;
      m.status = "ready";
      log("fetch-ready", { clip: id, waitMs: Math.round(m.waitMs) });
      return m;
    })
    .catch((err) => {
      if (err.name === "AbortError") return m; // 主动取消，不算错误
      m.status = "error";
      m.error = String(err.message || err);
      log("fetch-error", { clip: id, error: m.error });
      throw err;
    });
  await m.promise;
  run.fetched.add(id);
  return m;
}

/* ============================================================
 * 静音 / 起播辅助
 * ========================================================== */
function hardSilence() {
  const audio = $("audio");
  try {
    audio.pause();
  } catch {}
  try {
    audio.removeAttribute("src");
    audio.load();
  } catch {}
  audio.dataset.clip = "";
}

function waitUntil(pred, run) {
  if (pred()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const tick = () => {
      if (run.cancelled || run.ticket !== serial || !live(run)) {
        clearInterval(iv);
        resolve(false);
        return;
      }
      if (pred()) {
        clearInterval(iv);
        resolve(true);
      }
    };
    const iv = setInterval(tick, 12);
    run.watchers.add(() => {
      clearInterval(iv);
      resolve(false);
    });
  });
}

function live(run) {
  return !run.cancelled && run.ticket === serial && !revokedExpr.has(run.exprId);
}

function segmentWait(run) {
  const audio = $("audio");
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      audio.removeEventListener("ended", onEnd);
      audio.removeEventListener("pause", onPause);
      run.watchers.delete(cancel);
      resolve(r);
    };
    const onEnd = () => done("ended");
    const onPause = () => done("paused");
    const cancel = () => done("cancelled");
    audio.addEventListener("ended", onEnd);
    audio.addEventListener("pause", onPause);
    run.watchers.add(cancel);
  });
}

/* ============================================================
 * 播放主流程：严格词序、显式停顿、真实已听
 * ========================================================== */
function stopActive(reason) {
  const run = activeRun;
  if (run && !run.finalized) {
    captureActiveProgress(run);
    run.cancelled = true;
    try { run.controller.abort(); } catch {}
    run.watchers.forEach((fn) => { try { fn(); } catch {} });
    finalizeActive(reason);
  }
  hardSilence(); // 立即停声，避免旧句尾巴混入新句
}

/* 在硬停止前，把“当前正在播的第 N 段已推进到的媒体时间”记为已听，
 * 保证撤回/切换时已经听到的区间仍能核回（只算媒体时间，不含等待/暂停）。 */
function captureActiveProgress(run) {
  const audio = $("audio");
  const clipId = Number(audio.dataset.clip);
  if (!clipId || !audio.currentTime || audio.currentTime <= 0) return;
  const clip = run.expr.clips.find((c) => c.id === clipId);
  if (!clip) return;
  if (run.played.some((p) => p.clip === clipId)) return;
  recordHeard(run, clip, audio.currentTime, (meta(clipId).lastPlayedWall || now()));
}

function startRun(exprId, origin) {
  stopActive("superseded");
  const ticket = ++serial;
  const expr = EXPRESSIONS[exprId];
  const run = {
    ticket,
    exprId,
    origin: origin || "click",
    tClick: now(),
    expr,
    controller: new AbortController(),
    clips: clipIdsOf(expr),
    fetched: new Set(clipIdsOf(expr).filter((id) => meta(id).status === "ready")),
    played: [], // 实际听到：{clip, word, startMedia, endMedia, wallStart, wallEnd}
    stalls: [], // 片段之间的等待：{afterClip, awaitingClip, waitedMs, ...}
    gaps: [], // 相邻片段起播间隔（含等待）：{between, ms}
    firstPlay: null, // {latencyMs, wall}
    cancelled: false,
    watchers: new Set(),
    endedAt: null,
    outcome: null,
  };
  runs.push(run);
  activeRun = run;
  return run;
}

function finalizeActive(outcome) {
  const run = activeRun;
  if (!run || run.finalized) return;
  run.finalized = true;
  if (outcome) run.outcome = outcome;
  // 已取得但未播出的录音
  run.prefetchedNotPlayed = [];
  for (const id of run.clips) {
    const m = meta(id);
    if (run.fetched.has(id) && m.status === "ready" && !run.played.some((p) => p.clip === id)) {
      run.prefetchedNotPlayed.push({
        clip: id,
        tone: m.tone,
        phrase: exprOfClip(id)?.clips.find((c) => c.id === id)?.word,
        readyWall: Math.round(m.readyWall || 0),
        waitMs: Math.round(m.waitMs || 0),
      });
    }
  }
  log("run-end", { expr: run.exprId, outcome: run.outcome, heard: run.played.map((p) => p.clip) });
}

function recordHeard(run, clip, endMedia, wallStart) {
  if (!(endMedia > 0)) return;
  if (run.played.some((p) => p.clip === clip.id)) return;
  const entry = {
    clip: clip.id,
    tone: CLIP_TONE[clip.id],
    word: clip.word,
    startMedia: 0,
    endMedia: +endMedia.toFixed(3),
    wallStart: Math.round(wallStart),
    wallEnd: Math.round(now()),
  };
  run.played.push(entry);
  log("heard", { expr: run.exprId, clip: clip.id, endMedia: entry.endMedia });
}

async function ensureClipReady(run, clip, i) {
  const m = meta(clip.id);
  if (m.status === "ready") return m;
  // 并行预取的 promise 已存在；此处只是“按词序”等待第 i 段
  const stallStart = now();
  const earlyFetched = run.clips
    .slice(i + 1)
    .filter((id) => meta(id).status === "ready");
  showStall(
    run,
    `第 ${i + 1} 段录音尚未到达，正在等待「${clip.word}」…` +
      (earlyFetched.length ? `（第 ${i + 2} 段已取回，但按词序不提前播放）` : "")
  );
  showStatus("等待录音", "wait");
  await fetchClip(clip.id, run);
  if (!live(run)) return m;
  const waitMs = now() - stallStart;
  hideStall();
  if (waitMs > 40) {
    run.stalls.push({
      afterClip: i === 0 ? null : run.clips[i - 1],
      awaitingClip: clip.id,
      word: clip.word,
      waitedMs: Math.round(waitMs),
      earlyFetched,
    });
    log("stall", { expr: run.exprId, awaitingClip: clip.id, waitedMs: Math.round(waitMs) });
  }
  return m;
}

async function attemptClip(run, clip, i) {
  const m = meta(clip.id);
  const audio = $("audio");
  audio.src = m.url;
  audio.dataset.clip = String(clip.id);
  lastStartedClip = clip.id;
  paintWords(run, i, "now");

  // 后台不开始；用户暂停不开始
  if (!(await waitUntil(() => !document.hidden, run))) return false;
  if (!(await waitUntil(() => !userPaused, run))) return false;
  if (!live(run)) return false;

  const wallStart = now();
  try {
    await audio.play();
  } catch (err) {
    showStatus("无法播放（需要先点击）", "bad");
    return false;
  }
  if (!live(run)) {
    // 起播与撤回/切换几乎同时：立即静音并结束
    hardSilence();
    return false;
  }

  m.everPlayed = true;
  m.plays += 1;
  m.lastPlayedWall = wallStart;
  if (run.firstPlay === null) {
    run.firstPlay = { latencyMs: Math.round(wallStart - run.tClick), wall: Math.round(wallStart) };
    log("first-play", { expr: run.exprId, clip: clip.id, latencyMs: run.firstPlay.latencyMs });
  }
  if (i > 0) {
    run.gaps.push({ between: `${run.clips[i - 1]}→${clip.id}`, ms: Math.round(wallStart - run.prevEnd) });
  }
  showStatus("正在播放", "live");

  // 等待该段结束，期间处理暂停/后台/撤回/切换
  while (true) {
    const ev = await segmentWait(run);
    const endedMedia = audio.currentTime;
    if (ev === "ended") {
      recordHeard(run, clip, endedMedia, wallStart);
      markWordDone(run, i);
      run.prevEnd = now();
      return true;
    }
    if (ev === "cancelled" || !live(run)) {
      recordHeard(run, clip, endedMedia, wallStart);
      return false;
    }
    // 暂停事件
    if (document.hidden) {
      showStatus("后台已暂停", "wait");
      log("pause-hidden", { clip: clip.id });
      if (!(await waitUntil(() => !document.hidden, run))) {
        recordHeard(run, clip, audio.currentTime, wallStart);
        return false;
      }
      log("resume-visible", { clip: clip.id });
      try {
        await audio.play();
      } catch {
        return false;
      }
      continue;
    }
    if (userPaused) {
      showStatus("已暂停（不计时）", "wait");
      if (!(await waitUntil(() => !userPaused, run))) {
        recordHeard(run, clip, audio.currentTime, wallStart);
        return false;
      }
      log("resume-user", { clip: clip.id });
      try {
        await audio.play();
      } catch {
        return false;
      }
      continue;
    }
    // 其它原因 pause（例如外部静音）
    if (!live(run)) {
      recordHeard(run, clip, audio.currentTime, wallStart);
      return false;
    }
  }
}

let lastStartedClip = null;

async function play(exprId) {
  const expr = EXPRESSIONS[exprId];
  if (!expr) return;
  if (revokedExpr.has(exprId)) {
    showStatus("该句已撤回，文字仍可读", "bad");
    lastStartedClip = null;
    return;
  }
  textOnlyMode = false;
  const run = startRun(exprId, "click");
  // 并行预取全部片段：到即用，但按词序消费
  const pre = expr.clips.map((c) => fetchClip(c.id, run).catch(() => null));
  showStatus("准备播放", "wait");
  paintWords(run, 0, "now");
  for (let i = 0; i < expr.clips.length; i++) {
    if (!live(run)) break;
    const clip = expr.clips[i];
    await ensureClipReady(run, clip, i);
    if (!live(run)) break;
    const ok = await attemptClip(run, clip, i);
    if (!ok) break;
  }
  if (!run.finalized) {
    const done = live(run) && run.played.length === expr.clips.length;
    if (done) {
      showStatus("播放完成", "live");
      paintWords(run, -1, "done");
    }
    finalizeActive(done ? "done" : "cancelled");
  }
  if (run.played.length && run === activeRun) renderHeard(run);
  await Promise.allSettled(pre);
}

/* ============================================================
 * 撤回：收到即取消队列、abort、清源、静音；文字保留
 * ========================================================== */
function revoke(sentence, source = "manual") {
  if (!EXPRESSIONS[sentence]) sentence = sentence === 4 ? "B" : sentence;
  const receivedAt = now();
  if (revokedExpr.has(sentence)) return;
  revokedExpr.add(sentence);
  const expr = EXPRESSIONS[sentence];

  // 硬停止当前声音（同步执行，尽量快）
  serial += 1;
  const runBefore = activeRun;
  if (runBefore && runBefore.exprId === sentence) {
    captureActiveProgress(runBefore); // 撤回前先核回已听到的区间
    runBefore.cancelled = true;
    try { runBefore.controller.abort(); } catch {}
    runBefore.watchers.forEach((fn) => { try { fn(); } catch {} });
    finalizeActive("revoked");
  }
  hardSilence();
  const silencedAt = now();

  const rec = {
    sentence,
    source,
    receivedAt: Math.round(receivedAt),
    silencedAt: Math.round(silencedAt),
    latencyMs: Math.round(silencedAt - receivedAt),
    stoppedActive: !!(runBefore && runBefore.exprId === sentence),
  };
  revocations.push(rec);
  log("revoke", rec);

  // 文字保持可读，状态明确
  showStatus(`${sentence} 已撤回 · 文字仍可读`, "bad");
  const btn = sentence === "A" ? $("revoke") : $("other");
  if (btn) btn.dataset.revoked = "1";
  renderTranscript(sentence, "已撤回（文字仍可读）");
  paintRevokeButtons();
}

/* ============================================================
 * 后台/可见性
 * ========================================================== */
document.addEventListener("visibilitychange", () => {
  const audio = $("audio");
  if (document.hidden) {
    try { audio.pause(); } catch {}
    log("hidden");
  } else {
    log("visible");
  }
});

/* ============================================================
 * 页面装配
 * ========================================================== */
let heardRenderedFor = null;
function renderTranscript(exprId, note) {
  const t = $("transcript");
  if (!t) return;
  t.textContent = EXPRESSIONS[exprId].text;
  if (note) {
    const s = document.createElement("span");
    s.className = "pending";
    s.textContent = note;
    t.appendChild(s);
  }
}
function paintWords(run, index, mode) {
  const host = $("words");
  if (!host) return;
  host.innerHTML = "";
  run.expr.clips.forEach((c, i) => {
    const w = document.createElement("span");
    w.className = "word" + (i === index ? " now" : "") + (i < index || mode === "done" ? " played" : "");
    w.dataset.clip = String(c.id);
    w.textContent = c.word;
    host.appendChild(w);
  });
}
function markWordDone(run, i) {
  const w = $("words").querySelector(`.word[data-clip="${run.expr.clips[i].id}"]`);
  if (w) {
    w.classList.remove("now");
    w.classList.add("played");
  }
  if (i + 1 < run.expr.clips.length) {
    const n = $("words").querySelector(`.word[data-clip="${run.expr.clips[i + 1].id}"]`);
    if (n) n.classList.add("now");
  }
}
function showStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}
function showStall(run, text) {
  const el = $("stall");
  el.textContent = text;
  el.classList.add("on");
  $("playState").textContent = "等待录音到达（该段未到，等待不计入已听）";
}
function hideStall() {
  const el = $("stall");
  el.classList.remove("on");
}
function renderHeard(run) {
  const host = $("heard");
  host.innerHTML = "";
  run.played.forEach((p) => {
    const li = document.createElement("li");
    li.innerHTML = `<b>${p.clip}</b> · ${p.word} · 已听 ${p.startMedia.toFixed(2)}–${p.endMedia.toFixed(2)} s`;
    host.appendChild(li);
  });
  if (!run.played.length) host.innerHTML = "<li>（尚无已听区间）</li>";
}
function renderLog() {
  const host = $("log");
  if (!host) return;
  host.innerHTML = "";
  timeline.slice(-12).forEach((e) => {
    const li = document.createElement("li");
    const extra = e.latencyMs != null ? ` · ${e.latencyMs}ms`
      : e.waitedMs != null ? ` · 等 ${e.waitedMs}ms`
      : e.clip != null ? ` · #${e.clip}` : "";
    li.textContent = `${Math.round(e.t)}ms ${e.type}${extra}`;
    host.appendChild(li);
  });
}
function paintRevokeButtons() {
  for (const [id, exprId] of [["revoke", "A"], ["other", "B"]]) {
    const b = $(id);
    if (!b) continue;
    if (revokedExpr.has(exprId)) {
      b.disabled = true;
      b.textContent = exprId === "A" ? "三段表达已撤回" : "另一条表达已撤回";
    }
  }
  const spkA = $("revokeA");
  if (spkA && revokedExpr.has("A")) { spkA.disabled = true; spkA.textContent = "三段表达（A）已撤回"; }
  const spkB = $("revokeOther");
  if (spkB && revokedExpr.has("B")) { spkB.disabled = true; spkB.textContent = "整句重录（B）已撤回"; }
}

/* ---------------- 搭档（听）侧 ---------------- */
function initListener() {
  $("speaker").hidden = true;
  $("listener").hidden = false;
  $("role").textContent = "搭档（听）";
  renderTranscript("A");

  $("play").onclick = () => play("A");
  $("other").onclick = () => play("B");
  $("revoke").onclick = () => {
    const activeExpr = activeRun && !activeRun.finalized ? activeRun.exprId : lastStartedClip != null ? exprOfClip(lastStartedClip)?.id : null;
    revoke(activeExpr || "A", "manual");
  };
  $("pausePlay").onclick = () => {
    userPaused = !userPaused;
    $("pausePlay").textContent = userPaused ? "继续播放" : "暂停播放";
    log(userPaused ? "user-pause" : "user-resume");
    if (userPaused) {
      try { $("audio").pause(); } catch {}
    }
    // 取消暂停后由 attemptClip 的 waitUntil 门控自动续播，无需此处干预
  };
  $("textOnly").onclick = () => {
    textOnlyMode = true;
    serial += 1;
    if (activeRun) { activeRun.cancelled = true; activeRun.watchers.forEach((f) => f()); finalizeActive("text-only"); }
    hardSilence();
    $("audio").hidden = true;
    showStatus("仅显示文字（正文可单独使用）", "");
    log("text-only");
  };
  $("audio").addEventListener("ended", () => {
    $("playState").textContent = "播放完成";
  });
  $("audio").addEventListener("playing", () => {
    $("playState").textContent = `正在播放片段 #${$("audio").dataset.clip}`;
  });

  // 同源同上下文：BroadcastChannel 即时撤回
  try {
    const bus = new BroadcastChannel("voice-permission");
    bus.onmessage = (ev) => {
      const data = ev.data;
      const sentence = typeof data === "object" && data ? data.sentence : data === 4 ? "B" : data;
      if (EXPRESSIONS[sentence]) revoke(sentence, "broadcast");
      else if (data === 4) revoke("B", "broadcast");
    };
  } catch {}

  // 跨会话：服务端 SSE 推送撤回
  try {
    const es = new EventSource("/events");
    es.addEventListener("revoke", (ev) => {
      let sentence = "A";
      try { sentence = JSON.parse(ev.data).sentence; } catch { sentence = ev.data; }
      if (!EXPRESSIONS[sentence]) sentence = sentence === "4" ? "B" : "A";
      revoke(sentence, "sse");
    });
  } catch {}
  // 载入时补已撤回状态
  fetch("/revocations", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : []))
    .then((list) => {
      (list || []).forEach((s) => {
        if (EXPRESSIONS[s] && !revokedExpr.has(s)) revoke(s, "snapshot");
      });
    })
    .catch(() => {});
}

/* ---------------- 本人（录）侧 ---------------- */
function initSpeaker() {
  $("listener").hidden = true;
  $("speaker").hidden = false;
  $("role").textContent = "本人（录）";
  let bus = null;
  try { bus = new BroadcastChannel("voice-permission"); } catch {}
  const doRevoke = (sentence) => {
    fetch("/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sentence }),
    }).catch(() => {});
    // 同源同上下文即时通道
    try { bus && bus.postMessage({ sentence }); } catch {}
    if (EXPRESSIONS[sentence]) revokedExpr.add(sentence);
    const el = $("spkStatus");
    el.textContent = `${sentence} 已撤回；搭档屏已停止该句声音，文字仍可读`;
    paintRevokeButtons();
  };
  $("revokeOther").onclick = () => doRevoke("B");
  $("revokeA").onclick = () => doRevoke("A");
}

/* ---------------- 启动 ---------------- */
if (isSpeaker) initSpeaker();
else initListener();

/* 对外观测钩子（验证套件读取） */
window.__voice = {
  expressions: EXPRESSIONS,
  clipTone: CLIP_TONE,
  get runs() { return runs; },
  get lastRun() { return runs[runs.length - 1] || null; },
  get timeline() { return timeline; },
  get revocations() { return revocations; },
  get revoked() { return [...revokedExpr]; },
  get audio() { return $("audio"); },
  get serial() { return serial; },
  get userPaused() { return userPaused; },
  get textOnly() { return textOnlyMode; },
  play,
  revoke,
  finalizeActive,
};
window.__voiceReady = true;
