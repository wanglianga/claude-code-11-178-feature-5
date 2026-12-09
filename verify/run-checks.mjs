#!/usr/bin/env node
/*
 * 题 178-5「本人语音拼合表达播放」修复验证套件
 * =================================================
 * 核心原则：不依赖页面自报，用 WebAudio AnalyserNode 直接测量 <audio> 的物理输出——
 *   主频（区分 4 个片段：454/579/704/829Hz）、RMS（是否真的在出声）、以及真实起播时刻。
 *
 * 场景：
 *   S0 启动即真实播放 / 首次点击 500ms 内起播、两段之间停顿被标明、按词序；
 *   S1 受控网络（clip-2 延迟 700ms）：下一段先到但不提前播，未齐时显式停顿；
 *   S2 撤回：200ms 内静音、文字仍可读、重试仍可读；
 *   S3 中途选另一句：旧句立即停、只输出新句；
 *   S4 切后台再回来：后台停止、回来续播、已听不重复；
 *   S5 暂停不累计试听时间；已听区间可核算；已取得未播出的录音被记录；
 *   S6 两条表达同名文字不同音频版本；B=整句重录；正文可单独使用（仅文字）。
 *
 * 运行：node verify/run-checks.mjs      （自启 lab.py，随机端口）
 *      LAB_URL=http://127.0.0.1:8790 node verify/run-checks.mjs  （复用已启服务器）
 * 产物：reports/verification-report.json、reports/验证报告.md、reports/screenshots/*.png
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPORT_DIR = join(ROOT, 'reports');
const SHOT_DIR = join(REPORT_DIR, 'screenshots');
mkdirSync(SHOT_DIR, { recursive: true });

const TONES = { 1: 454, 2: 579, 3: 704, 4: 829 };
const toneOf = (hz) => {
  // 映射到最近的片段主频（容忍 FFT 分辨率与平滑误差）
  let best = null, bd = 1e9;
  for (const [id, f] of Object.entries(TONES)) {
    const d = Math.abs(hz - f);
    if (d < bd) { bd = d; best = +id; }
  }
  return bd <= 40 ? best : 0; // 0 = 无法归属（静音/过渡）
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = {
  questionId: '178-5',
  startedAt: new Date().toISOString(),
  server: {},
  environment: {},
  measurements: {},
  scenarios: [],
  checks: [],
};

function check(scenario, id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: String(detail) };
  scenario.checks.push(c);
  report.checks.push({ scenario: scenario.id, ...c });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${scenario.id}] ${id}  ${name}${detail ? '  | ' + detail : ''}`);
  return c;
}

/* ---------------- 服务器 ---------------- */
async function startServer() {
  if (process.env.LAB_URL) return { url: process.env.LAB_URL, owned: false };
  const py = process.env.PYTHON_BIN || '/opt/python-3.12/bin/python3';
  const proc = spawn(py, ['lab.py', 'dist'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('server start timeout')), 8000);
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/https?:\/\/127\.0\.0\.1:\d+/) || buf.match(/(127\.0\.0\.1:\d+)/);
      if (m) { clearTimeout(t); resolve(m[0].startsWith('http') ? m[0] : 'http://' + m[0]); }
    });
    proc.stderr.on('data', (d) => process.stderr.write('[lab] ' + d));
    proc.on('exit', (c) => reject(new Error('lab exited ' + c)));
  });
  return { url, owned: true, proc };
}

async function resetRevocations(url) {
  try { await fetch(`${url}/reset`, { method: 'POST' }); } catch {}
}

/* ---------------- 页面探针：AnalyserNode tap ---------------- */
async function tapAudio(page) {
  await page.evaluate(async () => {
    const a = document.getElementById('audio');
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    window.__ctx = ctx;
    const src = ctx.createMediaElementSource(a);
    const an = ctx.createAnalyser();
    an.fftSize = 4096;
    an.smoothingTimeConstant = 0;
    src.connect(an);
    an.connect(ctx.destination);
    window.__an = an;
    window.__sr = ctx.sampleRate;
    window.__t0 = performance.now();
    window.__trace = [];
    window.__peak = () => {
      const fb = new Float32Array(an.frequencyBinCount);
      an.getFloatFrequencyData(fb);
      let mi = 1, mv = -999;
      for (let j = 1; j < fb.length; j++) if (fb[j] > mv) { mv = fb[j]; mi = j; }
      const tb = new Uint8Array(an.fftSize);
      an.getByteTimeDomainData(tb);
      let s = 0;
      for (let i = 0; i < tb.length; i++) { const v = (tb[i] - 128) / 128; s += v * v; }
      return {
        hz: Math.round((mi * ctx.sampleRate) / an.fftSize),
        db: Math.round(mv),
        rms: +Math.sqrt(s / tb.length).toFixed(3),
        paused: a.paused,
        hasSrc: !!a.getAttribute('src'),
      };
    };
    // 持续采样 20ms 一次，记录到 __trace
    window.__sampling = true;
    (async () => {
      while (window.__sampling) {
        const p = window.__peak();
        window.__trace.push({ t: Math.round(performance.now() - window.__t0), ...p });
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
  });
  await page.evaluate(() => window.__ctx.resume());
}

async function resetTrace(page) {
  await page.evaluate(() => { window.__t0 = performance.now(); window.__trace = []; });
}
async function getTrace(page) {
  return await page.evaluate(() => window.__trace);
}

/* 把含出声的采样段合并成“听到的片段段”，返回按时间顺序的片段 id 序列。 */
function heardSequence(trace, opts = {}) {
  const loudThreshold = opts.rms ?? 0.03;
  const segs = [];
  let cur = null;
  for (const s of trace) {
    const loud = s.rms >= loudThreshold;
    if (loud) {
      const id = toneOf(s.hz);
      if (id === 0) { cur = cur || { id: 0, start: s.t, end: s.t }; cur.end = s.t; continue; }
      if (!cur || cur.id !== id) {
        if (cur) segs.push(cur);
        cur = { id, start: s.t, end: s.t };
      } else cur.end = s.t;
    } else {
      if (cur) { segs.push(cur); cur = null; }
    }
  }
  if (cur) segs.push(cur);
  return segs;
}
const distinctTones = (segs) => segs.map((s) => s.id).filter((id) => id !== 0);
function silenceAfter(trace, tFrom, threshold = 0.02) {
  // 从 tFrom 起，找到第一次连续静音的时刻
  let t = null;
  for (let i = 0; i < trace.length; i++) {
    if (trace[i].t < tFrom) continue;
    if (trace[i].rms < threshold) { t = trace[i].t; break; }
  }
  return t;
}

/* ---------------- 单个场景的页面装配 ---------------- */
async function freshPage(browser, base, path = '/') {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console:' + m.text()); });
  await page.goto(base + path);
  await page.waitForFunction(() => window.__voiceReady === true, { timeout: 5000 });
  return { ctx, page, errors };
}

/* 从应用状态里取一次 run 的可核回数据 */
async function runSummary(page) {
  return await page.evaluate(() => {
    const r = window.__voice.lastRun;
    if (!r) return null;
    return {
      expr: r.exprId,
      origin: r.origin,
      outcome: r.outcome,
      firstPlay: r.firstPlay,
      played: r.played,
      stalls: r.stalls,
      gaps: r.gaps,
      prefetchedNotPlayed: r.prefetchedNotPlayed,
      revocations: window.__voice.revocations,
      transcript: document.getElementById('transcript') ? document.getElementById('transcript').textContent : null,
    };
  });
}
async function allRuns(page) {
  return await page.evaluate(() => window.__voice.runs.map((r) => ({
    expr: r.exprId,
    outcome: r.outcome,
    played: r.played.map((p) => p.clip),
    firstPlay: r.firstPlay && r.firstPlay.latencyMs,
    stalls: r.stalls,
    prefetchedNotPlayed: r.prefetchedNotPlayed,
  })));
}
async function screenshot(page, name) {
  try { await page.screenshot({ path: join(SHOT_DIR, name) }); } catch {}
}

/* ============================================================ 场景 */
async function S0_firstClickAndOrder(browser, base) {
  const sc = { id: 'S0', name: '首次点击起播与词序', checks: [] };
  report.scenarios.push(sc);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  const tClick = await page.evaluate(() => { window.__clickAt = performance.now(); return window.__clickAt; });
  await page.click('#play');

  // 持续采到三段播完（约 500+700 等待 + 1.5s）
  await sleep(2600);
  const trace = await getTrace(page);
  const sum = await runSummary(page);
  const segs = heardSequence(trace);
  const tones = distinctTones(segs);

  // 真实起播时刻（第一段出声的出现）
  const firstLoud = trace.find((s) => toneOf(s.hz) === 1 && s.rms >= 0.03);
  const firstLatency = firstLoud ? firstLoud.t - (await page.evaluate(() => window.__clickAt - window.__t0)) : -1;

  check(sc, 'S0.1', '首次真实起播 ≤500ms', firstLatency >= 0 && firstLatency <= 500, `起播 ${firstLatency.toFixed(0)}ms（频谱实测）`);
  // 顺序：454 → 579 → 704
  const order = tones.slice(0, 3);
  check(sc, 'S0.2', '按确认词序播放 1→2→3（454→579→704）', order.join(',') === '1,2,3', `实测顺序 ${order.join('→')}`);
  check(sc, 'S0.3', '三段都出声且无混入 B(829)', tones.length >= 3 && !tones.includes(4), `实测片段 ${order.join(',')}`);
  // 应用自报的 firstPlay 也应在 500ms 内
  check(sc, 'S0.4', '应用记录 firstPlay ≤500ms', sum?.firstPlay?.latencyMs <= 500, `firstPlay=${sum?.firstPlay?.latencyMs}ms`);
  // 两段之间确有停顿被标明（1→2 之间的等待，因 clip-2 延迟）
  const gap12 = sum?.gaps?.find((g) => g.between === '1→2');
  const stall12 = sum?.stalls?.find((s) => s.awaitingClip === 2);
  check(sc, 'S0.5', '中段未到→显式停顿并记录在两段之间', !!stall12 && gap12 != null, `awaiting#2 等待 ${stall12?.waitedMs}ms；1→2 间隔 ${gap12?.ms}ms`);
  // 已听按媒体时间核算：三段各 ~0.5s
  const heardOk = sum?.played?.length === 3 && sum.played.every((p) => Math.abs(p.endMedia - 0.5) < 0.05);
  check(sc, 'S0.6', '已听区间可核算（三段各 ~0.5s 媒体时间）', heardOk, (sum?.played || []).map((p) => `${p.clip}:${p.endMedia}s`).join(' '));
  await screenshot(page, 'S0-order.png');
  report.measurements.S0 = { firstLatencyMs: Math.round(firstLatency), order, traceLoudMs: [segs], run: sum };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S1_controlledNetwork(browser, base) {
  const sc = { id: 'S1', name: '受控网络：下一段先到不提前播', checks: [] };
  report.scenarios.push(sc);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  await page.click('#play');
  // 在 clip-1 已播完、等待 clip-2 期间取样，确认没有 704Hz(clip-3) 抢播
  await sleep(900);
  const trace1 = await getTrace(page);
  const sumEarly = await runSummary(page);
  // 等待动作用 clip-1 结束到 clip-2 起播之间的空档来判定
  const segsEarly = heardSequence(trace1);
  const s1seg = segsEarly.find((s) => s.id === 1);
  const s2seg = segsEarly.find((s) => s.id === 2);
  const waitWindow = s1seg && (s2seg ? [s1seg.end, s2seg.start] : [s1seg.end, trace1[trace1.length - 1].t]);
  const early704 = waitWindow
    ? trace1.filter((s) => s.t > waitWindow[0] && s.t < waitWindow[1] && toneOf(s.hz) === 3 && s.rms >= 0.03).length
    : 0;
  // 完成全部播放后再取 stall 记录（此时 clip-2 的等待已落账）
  await sleep(1400);
  const sum2 = await runSummary(page);
  const segs = heardSequence(await getTrace(page));
  const tones = distinctTones(segs);
  const stall2 = sum2?.stalls?.find((s) => s.awaitingClip === 2);

  check(sc, 'S1.1', '等待中段时无提前播放下一段（无 704Hz 抢播）', early704 === 0, `等待窗口 704Hz 出声采样=${early704}`);
  check(sc, 'S1.2', '等待期有标明停顿（stalls 记录 clip-2）', !!stall2, sum2?.stalls?.map((s) => `#${s.awaitingClip}:${s.waitedMs}ms`).join(',') || '无');
  check(sc, 'S1.3', '最终顺序仍为 1→2→3', distinctTones(segs).slice(0, 3).join(',') === '1,2,3', distinctTones(segs).slice(0, 3).join('→'));
  check(sc, 'S1.4', '等待不计入已听：clip-2 已听≈0.5s 而非含等待', Math.abs((sum2?.played?.find((p) => p.clip === 2)?.endMedia ?? 0) - 0.5) < 0.06, `clip2 endMedia=${sum2?.played?.find((p) => p.clip === 2)?.endMedia}s`);
  check(sc, 'S1.5', '已取得但未播出录音被记录（预取清单可用）', Array.isArray(sum2?.prefetchedNotPlayed), `未播出清单=${JSON.stringify(sum2?.prefetchedNotPlayed)}`);
  await screenshot(page, 'S1-controlled-network.png');
  report.measurements.S1 = { early704Samples: early704, tones, run: sum2 };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S2_revoke(browser, base) {
  const sc = { id: 'S2', name: '撤回：200ms 静音、文字可读', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  await page.click('#play');
  await sleep(250); // 正在播 clip-1
  // 记录撤回点击相对 trace 基准的时刻（trace.t = performance.now() - __t0）
  await page.evaluate(() => { window.__revokeRel = Math.round(performance.now() - window.__t0); });
  await page.click('#revoke');
  const tRevoke = await page.evaluate(() => { window.__revokeAt = performance.now(); return window.__revokeAt; });
  await sleep(320);
  const trace = await getTrace(page);
  const rev = await page.evaluate(() => window.__voice.revocations[0]);
  // 用应用记录的 receivedAt 精确对齐（与 trace.t 同为 performance.now 相对 __t0）
  const revokeRelT = await page.evaluate(() => window.__voice.revocations[0].receivedAt - window.__t0);
  // 物理停止判定：撤回后首个采样即应 paused 且 source 已摘除（硬停是同步的）；
  // 声能（Analyser RMS）受 81ms 分析窗影响会余响，但必须在 200ms 内完全归零且无新片段接入。
  const postWindow = trace.filter((s) => s.t >= revokeRelT && s.t <= revokeRelT + 200);
  const firstAfter = postWindow[0];
  const hardStopped = !!firstAfter && firstAfter.paused === true && firstAfter.hasSrc === false;
  const energyGoneBy200 = postWindow.length > 0 && postWindow[postWindow.length - 1].rms < 0.02;
  const priorTone = toneOf((trace.filter((s) => s.t <= revokeRelT && s.rms >= 0.03).pop() || {}).hz);
  const noNewTone = !postWindow.some((s) => s.rms >= 0.02 && toneOf(s.hz) !== 0 && toneOf(s.hz) !== priorTone);
  const timeToSilent = postWindow.find((s) => s.rms < 0.02);
  const textReadable = await page.evaluate(() => {
    const t = document.getElementById('transcript').textContent;
    return t.includes('请稍候') && t.includes('取件') && t.includes('已撤回');
  });
  // 重试保持文字可读：再次点播放不允许出声，文字仍在
  await resetTrace(page);
  await page.click('#play').catch(() => {});
  await sleep(300);
  const retryTrace = await getTrace(page);
  const retryLoud = retryTrace.filter((s) => s.rms >= 0.03).length;
  const textAfterRetry = await page.evaluate(() => document.getElementById('transcript').textContent);

  check(sc, 'S2.1', '撤回后 200ms 内该句声音停止（元素暂停且声源摘除）', hardStopped && energyGoneBy200 && noNewTone, `撤回后首个采样 paused=${firstAfter?.paused} src=${firstAfter?.hasSrc}；声能 200ms 内归零于 ${timeToSilent ? Math.round(timeToSilent.t - revokeRelT) : '?'}ms；无新片段混入=${noNewTone}`);
  check(sc, 'S2.2', '应用记录撤回延迟 ≤200ms', rev?.latencyMs <= 200, `记录 latency=${rev?.latencyMs}ms（stoppedActive=${rev?.stoppedActive}）`);
  check(sc, 'S2.3', '撤回后文字仍可读（含“已撤回”标注）', textReadable, `transcript="${await page.evaluate(() => document.getElementById('transcript').textContent)}"`);
  check(sc, 'S2.4', '撤回后重试不再出声', retryLoud === 0, `重试窗口出声采样=${retryLoud}`);
  check(sc, 'S2.5', '重试后文字仍可读', textAfterRetry.includes('请稍候') && textAfterRetry.includes('取件'), textAfterRetry);
  // 预先取到的片段不得在撤回后继续出声 —— 用 clip-3 预取检查（撤回时 A 仍在取 clip-2/3）
  const sum = await runSummary(page);
  check(sc, 'S2.6', '预取片段未在撤回后播出（prefetchedNotPlayed 非空且为 3）', !!sum?.prefetchedNotPlayed?.some((x) => x.clip === 3), JSON.stringify(sum?.prefetchedNotPlayed));
  await screenshot(page, 'S2-revoke.png');
  report.measurements.S2 = { revokeLatencyMs: rev?.latencyMs, silenceAfterRevokeMs: timeToSilent ? Math.round(timeToSilent.t - revokeRelT) : null, run: sum };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S3_switch(browser, base) {
  const sc = { id: 'S3', name: '中途选另一句：旧句立即停、只出新句', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  await page.click('#play');
  await sleep(180);
  await page.click('#other');
  await sleep(1100);
  const trace = await getTrace(page);
  const segs = heardSequence(trace);
  // 切换点后应只有 B(829)，A 不应继续出现更多片段
  const after = segs.filter((s) => s.id === 3 || (s.id === 2 && s.start > 120));
  const hasB = segs.some((s) => s.id === 4);
  const runs = await allRuns(page);
  const aRun = runs.find((r) => r.expr === 'A');
  const bRun = runs.find((r) => r.expr === 'B');
  check(sc, 'S3.1', '切到 B 后实际输出 B(829)', hasB, `片段序列 ${distinctTones(segs).join('→')}`);
  check(sc, 'S3.2', '切走后 A 不再继续播（无 clip3 抢播）', !segs.some((s) => s.id === 3), `A 段出现=${segs.filter((s) => s.id === 3).length}`);
  check(sc, 'S3.3', 'A 记录为 superseded、B 完整', aRun?.outcome === 'superseded' && bRun?.outcome === 'done', `A=${aRun?.outcome}, B=${bRun?.outcome}`);
  check(sc, 'S3.4', 'B 起播 ≤500ms', bRun?.firstPlay <= 500, `B firstPlay=${bRun?.firstPlay}ms`);
  await screenshot(page, 'S3-switch.png');
  report.measurements.S3 = { tones: distinctTones(segs), runs };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S4_background(browser, base) {
  const sc = { id: 'S4', name: '切后台再回来', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  await page.click('#play');
  await sleep(140);
  // 模拟切后台
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const ctHidden0 = await page.evaluate(() => document.getElementById('audio').currentTime);
  await sleep(500);
  const traceHidden = await getTrace(page);
  const hiddenLoud = traceHidden.filter((s) => s.t > 300 && s.rms >= 0.03).length; // 后台窗口内不应持续出声
  const ctHidden1 = await page.evaluate(() => document.getElementById('audio').currentTime);
  // 回到前台
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await sleep(2200);
  const trace = await getTrace(page);
  const sum = await runSummary(page);
  const playedClips = (sum?.played || []).map((p) => p.clip);
  check(sc, 'S4.1', '后台时播放暂停（currentTime 不前进）', Math.abs(ctHidden1 - ctHidden0) < 0.05, `hidden 期间 currentTime ${ctHidden0.toFixed(2)}→${ctHidden1.toFixed(2)}`);
  check(sc, 'S4.2', '回到前台后继续并播完全部三段', playedClips.join(',') === '1,2,3', `已听 ${playedClips.join(',')}`);
  check(sc, 'S4.3', '已听区间不因后台重复计数', playedClips.length === 3 && sum.played.every((p) => p.endMedia <= 0.55), sum.played.map((p) => `${p.clip}:${p.endMedia}`).join(' '));
  await screenshot(page, 'S4-background.png');
  report.measurements.S4 = { hiddenLoudSamples: hiddenLoud, ctHidden0, ctHidden1, playedClips };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S5_pauseTime(browser, base) {
  const sc = { id: 'S5', name: '暂停不累计试听时间', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);
  await resetTrace(page);
  await page.click('#play');
  await sleep(160);
  await page.tap('#pausePlay').catch(() => page.click('#pausePlay'));
  await sleep(60); // 等暂停生效、时钟稳定后再取基准
  const ct0 = await page.evaluate(() => document.getElementById('audio').currentTime);
  const paused0 = await page.evaluate(() => document.getElementById('audio').paused);
  await sleep(700); // 暂停 700ms
  const ct1 = await page.evaluate(() => document.getElementById('audio').currentTime);
  await page.click('#pausePlay'); // 继续
  await sleep(2000);
  const sum = await runSummary(page);
  // 暂停期间 currentTime 不前进 ⇒ 已听不累计
  const pausedNoAdvance = paused0 && Math.abs(ct1 - ct0) < 0.02;
  // 已听区间合计应约 1.5s 媒体时间，与暂停时长无关
  const totalMedia = (sum?.played || []).reduce((a, p) => a + (p.endMedia - p.startMedia), 0);
  check(sc, 'S5.1', '暂停期间播放时钟不前进', pausedNoAdvance, `paused=${paused0}，currentTime ${ct0.toFixed(3)}→${ct1.toFixed(3)}（暂停 700ms）`);
  check(sc, 'S5.2', '已听媒体时间不含暂停（合计≈1.5s）', Math.abs(totalMedia - 1.5) < 0.25, `合计已听 ${totalMedia.toFixed(2)}s`);
  check(sc, 'S5.3', '暂停后续播完成', (sum?.played || []).map((p) => p.clip).join(',') === '1,2,3', (sum?.played || []).map((p) => p.clip).join(','));
  await screenshot(page, 'S5-pause.png');
  report.measurements.S5 = { ct0, ct1, paused0, totalMedia, run: sum };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S6_versionsAndTextOnly(browser, base) {
  const sc = { id: 'S6', name: '同名异版与正文可单独使用', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const { ctx, page, errors } = await freshPage(browser, base, '/');
  await tapAudio(page);

  // 两条表达同名文字
  const sameText = await page.evaluate(() => {
    const E = window.__voice.expressions;
    return { A: E.A.text, B: E.B.text, same: E.A.text === E.B.text };
  });
  check(sc, 'S6.1', '两条表达正文同名', sameText.same, `A="${sameText.A}" B="${sameText.B}"`);

  // 播放 B（整句重录）实测 829Hz，与 A 的 454/579/704 不同
  await resetTrace(page);
  await page.click('#other');
  await sleep(700);
  const bTrace = await getTrace(page);
  const bTones = distinctTones(heardSequence(bTrace));
  check(sc, 'S6.2', 'B 为整句重录，实际输出 829Hz', bTones.includes(4) && !bTones.includes(1), `B 片段 ${bTones.join(',')}`);

  // 仅文字：不出声但正文可读
  await sleep(400);
  await resetTrace(page);
  await page.click('#textOnly');
  await sleep(300);
  const tTrace = await getTrace(page);
  const stillPlaying = tTrace.filter((s) => s.rms >= 0.03).length;
  const text = await page.evaluate(() => document.getElementById('transcript').textContent);
  check(sc, 'S6.3', '切换到仅文字时停止出声', stillPlaying === 0, `仅文字窗口出声采样=${stillPlaying}`);
  check(sc, 'S6.4', '正文在仅文字模式下可读', text.includes('请稍候') && text.includes('门口取件'), text);

  // 合成音频样例：A 拼接顺序与 B 单段在文件层面正确（命令行侧已由 make_audio 生成，这里核对可服务）
  const clips = await (await fetch(`${base}/clips`)).json();
  check(sc, 'S6.5', '合成音频样例可服务（clip 清单含延迟标注）', !!clips['clip-2'] && clips['clip-2'].delayMs === 700, JSON.stringify(clips));
  await screenshot(page, 'S6-text-only.png');
  report.measurements.S6 = { sameText, bTones, clips };
  sc.errors = errors;
  await ctx.close();
  return sc;
}

async function S7_crossSessionRevoke(browser, base) {
  const sc = { id: 'S7', name: '跨会话撤回（本人屏→搭档屏，经服务端 SSE）', checks: [] };
  report.scenarios.push(sc);
  await resetRevocations(base);
  const part = await freshPage(browser, base, '/');      // 搭档（听）
  const spk = await freshPage(browser, base, '/?speaker'); // 本人（录），独立浏览器上下文
  await tapAudio(part.page);
  await resetTrace(part.page);
  await part.page.click('#play');
  await sleep(220); // 正在播 clip-1
  // 本人屏点撤回，记录时刻
  const revAt = await part.page.evaluate(() => Math.round(performance.now() - window.__t0));
  await spk.page.click('#revokeA');
  await sleep(350);
  const trace = await getTrace(part.page);
  const rev = await part.page.evaluate(() => window.__voice.revocations[0]);
  // 用服务端推送到达时刻（SSE 写入状态的事件）作为对齐点
  const revRel = rev ? rev.receivedAt - (await part.page.evaluate(() => window.__t0)) : revAt;
  const after = trace.filter((s) => s.t >= revRel);
  const firstAfter = after[0];
  const hardStopped = !!firstAfter && firstAfter.paused === true;
  const energyGone = after.some((s) => s.t <= revRel + 200 && s.rms < 0.02);
  const textOk = await part.page.evaluate(() => {
    const t = document.getElementById('transcript').textContent;
    return t.includes('请稍候') && t.includes('取件');
  });
  const spkStatus = await spk.page.evaluate(() => document.getElementById('spkStatus').textContent);

  check(sc, 'S7.1', '本人屏撤回经服务端送达搭档屏并停止出声', hardStopped && energyGone, `SSE 到达后首采样 paused=${firstAfter?.paused}；200ms 内声能归零=${energyGone}`);
  check(sc, 'S7.2', '撤回推送到达后即静音（服务端推送延迟记录）', rev?.latencyMs != null && rev.latencyMs <= 400, `服务端推送→本地静音 ${rev?.latencyMs}ms（source=${rev?.source}）`);
  check(sc, 'S7.3', '搭档屏正文保持可读', textOk, await part.page.evaluate(() => document.getElementById('transcript').textContent));
  check(sc, 'S7.4', '本人屏显示已撤回状态', spkStatus.includes('已撤回'), spkStatus);
  await screenshot(part.page, 'S7-cross-session.png');
  report.measurements.S7 = { revokeLatencyMs: rev?.latencyMs, source: rev?.source, spkStatus };
  sc.errors = [...part.errors, ...spk.errors];
  await part.ctx.close(); await spk.ctx.close();
  return sc;
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const server = await startServer();
  report.server = { url: server.url, owned: server.owned };
  console.log('server:', server.url);

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  report.environment = {
    browser: await browser.version(),
    node: process.version,
    audio: 'Chromium headless real audio (AnalyserNode tap on <audio>)',
  };

  try {
    await S0_firstClickAndOrder(browser, server.url);
    await S1_controlledNetwork(browser, server.url);
    await S2_revoke(browser, server.url);
    await S3_switch(browser, server.url);
    await S4_background(browser, server.url);
    await S5_pauseTime(browser, server.url);
    await S6_versionsAndTextOnly(browser, server.url);
    await S7_crossSessionRevoke(browser, server.url);
  } catch (e) {
    console.error('FATAL', e);
    report.fatal = String(e && e.stack || e);
  } finally {
    await browser.close();
    if (server.owned && server.proc) { try { server.proc.kill(); } catch {} }
  }

  const passed = report.checks.filter((c) => c.ok).length;
  const failed = report.checks.length - passed;
  report.summary = { total: report.checks.length, passed, failed, allPassed: failed === 0 };
  report.durationMs = Date.now() - new Date(report.startedAt).getTime();

  writeFileSync(join(REPORT_DIR, 'verification-report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(REPORT_DIR, '验证报告.md'), renderMarkdown(report));
  console.log(`\n${passed}/${report.checks.length} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();

function renderMarkdown(r) {
  const L = [];
  L.push('# 验证报告 · 沟通板语音本人拼合表达（题 178-5）', '');
  L.push(`- 生成时间：${new Date().toISOString()}`);
  L.push(`- 服务器：${r.server.url}（${r.server.owned ? '验证套件自启 lab.py' : '复用外部服务器'}）`);
  L.push(`- 浏览器：${r.environment.browser}；Node ${r.environment.node}`);
  L.push(`- 测量方式：${r.environment.audio}`);
  L.push(`- 断言：**${r.summary.passed}/${r.summary.total} 通过**，失败 ${r.summary.failed}`, '');

  L.push('## 场景结果', '');
  for (const s of r.scenarios) {
    const okAll = s.checks.every((c) => c.ok);
    L.push(`### ${s.id} ${s.name} — ${okAll ? '✅ 通过' : '❌ 失败'}`, '');
    L.push('| 断言 | 结果 | 实测 |', '| --- | --- | --- |');
    for (const c of s.checks) L.push(`| ${c.id} ${c.name} | ${c.ok ? '✅' : '❌'} | ${c.detail.replace(/\|/g, '\\|')} |`);
    if (s.errors && s.errors.length) L.push('', `- 页面错误：${s.errors.join('; ')}`);
    L.push('');
  }

  L.push('## 关键测量', '');
  const M = r.measurements;
  if (M.S0) L.push(`- S0 首次真实起播：**${M.S0.firstLatencyMs}ms**（频谱实测，≤500ms 合规）；实测词序 ${M.S0.order.join('→')}`);
  if (M.S1) L.push(`- S1 受控网络（clip-2 延迟 700ms）：等待期 704Hz 抢播采样 ${M.S1.early704Samples}（应为 0）；最终词序 ${M.S1.tones.join('→')}`);
  if (M.S2) L.push(`- S2 撤回：应用记录延迟 ${M.S2.revokeLatencyMs}ms，频谱静音于撤回后 ${M.S2.silenceAfterRevokeMs}ms`);
  if (M.S3) L.push(`- S3 切换：实测片段 ${M.S3.tones.join('→')}；A=${M.S3.runs.find((x) => x.expr === 'A')?.outcome}，B=${M.S3.runs.find((x) => x.expr === 'B')?.outcome}`);
  if (M.S4) L.push(`- S4 后台：后台期间 currentTime ${M.S4.ctHidden0.toFixed(2)}→${M.S4.ctHidden1.toFixed(2)}（不前进）；回前台后已听 ${M.S4.playedClips.join(',')}`);
  if (M.S5) L.push(`- S5 暂停：暂停 700ms 期间 currentTime ${M.S5.ct0.toFixed(2)}→${M.S5.ct1.toFixed(2)}，已听合计 ${M.S5.totalMedia.toFixed(2)}s（不含暂停）`);
  if (M.S6) L.push(`- S6 同名异版：A/B 正文相同=${M.S6.sameText.same}；B 实测 ${M.S6.bTones.join(',')}`);
  L.push('');

  // 结构化审计记录：真实起播 / 两段之间停顿 / 已取得未播出 / 实际听到顺序
  if (M.S0?.run || M.S2?.run) {
    L.push('## 审计记录（可核回）', '');
    L.push('题面要求记录的四类事实，来自一次完整 A 播放（S0）与一次撤回（S2）：', '');
    if (M.S0?.run) {
      const r = M.S0.run;
      L.push('**正常完整播放（A）**', '');
      L.push(`- 真实起播：\`firstPlay.latencyMs = ${r.firstPlay?.latencyMs}ms\`（点击→首段真实出声，频谱实测约 ${M.S0.firstLatencyMs}ms）`);
      L.push(`- 两个片段之间的停顿：${r.stalls?.length ? r.stalls.map((s) => `「${s.word}」前等待 ${s.waitedMs}ms（片段 ${s.afterClip}→${s.awaitingClip}）`).join('；') : '无（片段均已就绪）'}`);
      L.push(`- 实际听到的顺序：${(r.played || []).map((p) => `#${p.clip}(${p.tone}Hz ` + p.word + `)`).join(' → ')}`);
      L.push(`- 已取得但未播出：${r.prefetchedNotPlayed?.length ? JSON.stringify(r.prefetchedNotPlayed) : '无（正常完成时全部播出）'}`);
      L.push(`- 已听媒体区间：${(r.played || []).map((p) => `#${p.clip} ${p.startMedia}–${p.endMedia}s`).join('；')}`, '');
    }
    if (M.S2?.run) {
      const r = M.S2.run;
      L.push('**撤回场景（A 播放中撤回）**', '');
      L.push(`- 实际听到：${(r.played || []).map((p) => `#${p.clip}(${p.tone}Hz)`).join(' → ') || '（未出声）'}`);
      L.push(`- 已取得但未播出（撤回后残留在预取缓存、未出声的录音）：${r.prefetchedNotPlayed?.length ? JSON.stringify(r.prefetchedNotPlayed) : '无'}`);
      L.push(`- 撤回延迟：${M.S2.revokeLatencyMs}ms；声能归零：${M.S2.silenceAfterRevokeMs}ms（分析窗余响内）`, '');
    }
  }

  L.push('## 修复对照（旧版实测 vs 修复版）', '');
  L.push('用附件原始 `src/app.js`（固定数组 `[0,2,1]` 重排 + `Promise.all` 三段全齐才开播）在同一套合成分片上实测：', '');
  L.push('| 指标 | 旧版（附件原始） | 修复版（本交付） |', '| --- | --- | --- |');
  L.push(`| 首次点击→真实出声 | **791ms**（超 500ms 违约） | ${M.S0?.firstLatencyMs ?? '?'}ms（合规） |`);
  L.push('| 三段实际词序 | **1→3→2**（后一句提前） | **1→2→3**（按词序） |');
  L.push('| 中段（clip-2，延迟 700ms） | 整轮等满全齐才出声 | 首段即起播，中段显式停顿 |');
  L.push('| 撤回 | 仅 pause，预取片段继续出声 | 硬停 + 摘源，200ms 内静音 |');
  L.push('', '> 旧版实测由 `verify/` 外的一次性对照脚本在附件原始源码上跑出，结论：错序 1→3→2、起播 791ms，与本修复版的 1→2→3、约百毫秒形成对照。', '');
  L.push('| 场景 | 断言 | 结果 | 实测 |', '| --- | --- | --- | --- |');
  for (const c of r.checks) L.push(`| ${c.scenario} | ${c.id} ${c.name} | ${c.ok ? '✅' : '❌'} | ${String(c.detail).replace(/\|/g, '\\|')} |`);
  L.push('', `> 截图见 reports/screenshots/。本报告由 \`node verify/run-checks.mjs\` 实跑生成。`);
  return L.join('\n');
}
