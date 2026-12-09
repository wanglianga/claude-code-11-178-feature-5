# 沟通板语音 · 本人声音拼合表达（修复交付）

搭档听到的，是一句用**本人声音**拼出来的表达。旧版存在两个致命问题：网络返回顺序一变，就把后一句提前播了出来；用户语音撤回后，预先取到的片段还在继续出声。本目录是修复后的可重建工程：**严格按确认词序播放、未齐时显式停顿、等待不计入已听、撤回 200ms 内静音且文字保持可读**，并提供一键 Docker / Compose 启动，以及用 **AnalyserNode 实测真实输出**的 Playwright 验证套件与合成音频样例。

> 两条表达同名（「请稍候，随后到门口取件」）但音频版本不同：A 由三段录音按词序拼合（454/579/704 Hz），B 为整句重录（829 Hz）。正文可单独使用（仅文字模式）。

## 1. 修复对照（题面要求 → 实现）

| 题面要求 | 修复方式（`src/app.js`） |
| --- | --- |
| 三段录音按确认的词序播放，不调换词序 | 播放队列严格按 `EXPRESSIONS.A.clips = [1,2,3]` 顺序消费；旧版的固定数组 `[0,2,1]` 重排被删除；无任何提前播下一步 |
| 受控网络下中段晚到、下一段先到 | `lab.py` 对 `/clip-2.wav` 注入 **700ms** 延迟；播放器并行预取，但**仍按词序消费**——clip-3 先到也不会提前播 |
| 未齐时可出现**标明的停顿**，不能把等待记作已听 | 缺段时状态栏显示「等待录音」+ 黄色停顿条明确提示「第 N 段录音尚未到达」；「已听」只按 `<audio>` 真实推进的媒体时间核算，等待/暂停/后台均不计入 |
| 首次点击后 500ms 内真实播放开始 | 先取第一段、到即起播，其余并行预取；实测首次出声约 **100–140ms**（频谱实测，见报告 S0），应用自报 `firstPlay` 约 15–30ms |
| 暂停不累计试听时间 | 暂停时 `<audio>` 时钟停留，恢复续播；已听区间按媒体时间，暂停 700ms 后合计仍≈1.5s（S5） |
| 撤回后 200ms 内停止该句声音、后续重试文字可读 | 撤回时同步 `pause + removeAttribute('src') + load()` 硬停并 abort 在途请求；实测元素立即 `paused=true, src=null`，声能 200ms 内归零（S2） |
| 中途选另一句 / 切后台再回来 都要验证实际输出 | 切换经 `stopActive()` 立即静音旧句再起新句（S3）；后台 `pause`、回前台续播、已听不重复（S4） |
| 已经听到的区间须能核回 | 每段记录 `startMedia/endMedia` 媒体区间并渲染到「已经听到的区间」；撤回/切换前先 `captureActiveProgress` 核回当前段已推进部分（S2 实测撤回前已听 clip-1 至 0.148s） |
| 记录真实起播、两段之间停顿、已取得但未播出的录音、实际听到顺序 | 每次播放一条 `run`：`firstPlay`、`gaps`、`stalls`、`prefetchedNotPlayed`、`played`（顺序）；报告「审计记录」小节可核回 |
| 不能混入另一条表达 | 每次播放只消费本表达的片段；切换先停旧句；验证用频谱确认无 829Hz 混入 A（S0.3） |
| 交付可重建源码、双方发布版、合成音频样例 | `src/` 源码 → `python build.py` → `dist/` 发布版；`/` 搭档屏 + `/?speaker` 本人屏；`make_audio.py` 生成 `assets/` 合成样例 |

## 2. 目录结构

```
/workspace/178-feature-5
├── lab.py                 # 服务端（标准库）：静态托管 + clip-2 延迟 700ms + 撤回 SSE + /healthz
├── build.py               # 可重建：src/ → dist/
├── make_audio.py          # 合成音频样例生成（4 片段 + A/B 拼接 + 错序对照组）
├── Dockerfile             # 一键镜像（python:3.12-slim，镜像内 RUN python build.py）
├── docker-compose.yml     # 一键启动，映射 8080，带 healthcheck
├── .dockerignore
├── scripts/run-local.sh   # 本地一键启动（自动用 /opt/python-3.12/bin/python3，先重建 dist）
├── src/                   # 源码（可重建）
│   ├── app.js             # 修复版播放器 + 双方页面
│   ├── index.html         # 静态外壳
│   └── clip-1..4.wav      # 附件合成音频样例（本人声音片段）
├── dist/                  # 发布版（build.py 产物，Docker 与服务端直接使用）
├── assets/                # 合成音频样例（音频校验用）
│   ├── samples/clip-1..4.wav
│   ├── sample-A.wav       # 454→579→704 按词序拼合
│   ├── sample-B.wav       # 829 整句重录
│   └── sample-misordered.wav  # 旧版错序 454→704→579（对照组）
├── verify/
│   ├── run-checks.mjs     # Playwright 物理验证（AnalyserNode 实测输出）
│   ├── package.json
│   └── node_modules/playwright -> 预装全局包
└── reports/               # 实跑产物：verification-report.json / 验证报告.md / screenshots/
```

## 3. 本地启动

环境已预装 Python 3.12.10（`/opt/python-3.12/bin/python3`），服务端**只用标准库**，无需 `pip install`。

```bash
# 方式 A：一键脚本（先重建 dist，再监听 127.0.0.1:8080）
bash scripts/run-local.sh                 # 可用 PORT=9090 HOST=0.0.0.0 覆盖

# 方式 B：手动重建后托管（固定端口）
python build.py
/opt/python-3.12/bin/python3 lab.py dist --host 127.0.0.1 --port 8080

# 方式 C：与附件复现入口一致（随机端口，打印地址后常驻）
python lab.py dist
```

启动后：

- **搭档屏（听）**：<http://127.0.0.1:8080/>
- **本人屏（录，撤回入口）**：<http://127.0.0.1:8080/?speaker>
- 健康检查：<http://127.0.0.1:8080/healthz> → `{"ok": true}`
- 片段清单（含中段延迟标注）：<http://127.0.0.1:8080/clips>

两个入口可在同一浏览器（BroadcastChannel 即时撤回）或不同浏览器会话（经服务端 SSE 推送撤回）中使用。

## 4. Docker 一键启动

```bash
docker compose up --build            # 构建并启动
# 搭档屏 http://localhost:8080/
# 本人屏 http://localhost:8080/?speaker
docker compose logs -f board         # 查看日志
docker compose down                  # 停止
```

镜像基于 `python:3.12-slim`，`COPY lab.py build.py src assets` 后 `RUN python build.py` 在镜像内重建 `dist`，无第三方依赖；Compose 内置 `/healthz` 健康检查。

## 5. 合成音频样例

```bash
python make_audio.py                 # 生成 assets/ 下全部样例（8kHz/0.5s 正弦，与附件同规格）
```

- `assets/sample-A.wav`：三段按确认词序拼合 → 454, 579, 704 Hz。
- `assets/sample-B.wav`：整句重录 → 829 Hz（与 A 同名文字、不同音频版本）。
- `assets/sample-misordered.wav`：旧版错序 → 454, 704, 579 Hz（对照，用来证明「后一句提前」的味道）。

## 6. 测试身份与验证入口（无需账号密码）

本工作台是单句表达的播放复核，没有登录体系；两个测试身份即两个角色入口：

| 测试身份 | 入口 URL | 说明 |
| --- | --- | --- |
| 搭档（听） | `/` | 播放三段表达（A）/ 另一条表达（B）/ 撤回当前句 / 暂停 / 仅文字；下方「已经听到的区间」「播放记录」可核回 |
| 本人（录） | `/?speaker` | 撤回 A / 撤回 B，经 BroadcastChannel（同上下文）与服务端 SSE（跨会话）送达搭档屏 |

对外观测钩子：`window.__voice`（`runs` / `timeline` / `revocations` / `audio` / `expressions` 等），验证套件据此并配合 AnalyserNode 实测。

## 7. 自动化验证（本题验证方式）

环境已全局安装 Playwright 1.65.1 与 Chromium（`/home/node/.cache/ms-playwright/chromium-1255`），`verify/node_modules/playwright` 已链接到全局包。

```bash
# 在工程根目录执行；脚本自启 lab.py（随机端口），7 个场景、36 项断言，生成报告与截图
node verify/run-checks.mjs

# 或复用已启动的服务器
LAB_URL=http://127.0.0.1:8080 node verify/run-checks.mjs
```

**测量方式（关键）**：不依赖页面自报，而是在 `<audio>` 上接 `MediaElementSource → AnalyserNode`，以 FFT 主频区分四个片段（454/579/704/829 Hz）、以 RMS 判断是否真在出声，从而**物理核对**词序、起播时刻、停顿、静音与混入。

场景覆盖：

- **S0** 首次点击真实起播 ≤500ms、词序 1→2→3、两段之间停顿被标明、已听按媒体时间核算；
- **S1** 受控网络（clip-2 延迟 700ms）：下一段先到但**不提前播**、等待不计入已听、预取清单可核；
- **S2** 撤回：200ms 内元素暂停且声源摘除、文字仍可读、重试不出声、预取片段未在撤回后播出；
- **S3** 中途选另一句：旧句立即停、只输出新句；
- **S4** 切后台再回来：后台播放时钟不前进、回前台续播、已听不重复；
- **S5** 暂停不累计试听时间；
- **S6** 两条表达同名异版（A/B 正文相同、B 实测 829Hz）、仅文字模式不出声而正文可读；
- **S7** 跨会话撤回（本人屏 → 搭档屏经服务端 SSE）。

产物：`reports/verification-report.json`、`reports/验证报告.md`（含断言、关键测量、审计记录、修复对照）、`reports/screenshots/*.png`。

### 最新一次实跑结论（见 `reports/验证报告.md`）

- **36/36 断言通过**；7 个场景全部通过。
- 首次点击→真实出声约 **100–140ms**（频谱实测，≤500ms 合规）；应用自报 `firstPlay` 约 15–30ms。
- 三段实际词序 **1→2→3**（454→579→704）；对照旧版实测为 **1→3→2**、起播 **791ms**（逾 500ms）。
- 受控网络：clip-2 延迟 700ms 时，等待期 **704Hz 抢播采样 = 0**；clip-2 已听≈0.5s（等待未计入）。
- 撤回：元素立即 `paused=true, src=null`，声能 200ms 内归零；撤回前已听到的 clip-1（约 0.15s）可核回；文字「请稍候，随后到门口取件」保持可读（跨会话经 SSE 同样成立）。
- 暂停 700ms 后已听合计仍≈1.5s；切后台期间 `currentTime` 不前进、回前台续播完成。

> 以上均为本机实跑结果（`node verify/run-checks.mjs`），报告与截图由脚本生成，非人工填写。
