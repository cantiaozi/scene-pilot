# ScenePilot

> 自然语言驱动的 Web 3D 后处理工作台 —— 对着 3D 画布说一句“把压力云图在 y=0 切一刀、叠流线、出三视图”，系统自己把操作执行完并把图交回来。

![ScenePilot UI](screenshots/ui.png)

ScenePilot 把 three.js 渲染能力拆成 **12 个模型可调用的 MCP 工具**，让 LLM 通过真实场景状态完成 CFD/CAE 后处理；DeepSeek 模式另带一个 **browser-scoped computer-use** 工具（截图 + 鼠标/键盘/滚动/拖拽），用于界面问答和长尾 UI 操作。项目完全从零实现，默认使用程序化合成数据，`pnpm dev` 一条命令启动，**无需 API Key 也能跑**。

当前版本：**v0.2（P0 MVP）**。系统评测 **24/24（100%）**，平均 **2.21** 次工具调用。

---

## 目录

- [为什么做这个](#为什么做这个)
- [快速开始](#快速开始)
- [三种运行模式](#三种运行模式)
- [工具契约](#工具契约)
- [架构](#架构)
- [常用命令](#常用命令)
- [评测结果](#评测结果)
- [浏览器 E2E](#浏览器-e2e)
- [接入 MCP 客户端](#接入-mcp-客户端)
- [数据与真实模型](#数据与真实模型)
- [已知取舍与限制](#已知取舍与限制)
- [合规](#合规)
- [目录结构](#目录结构)

---

## 为什么做这个

CFD 后处理是典型的“操作密集、路径固定、重复度高”的工作：找字段 → 调色带 → 调范围 → 切面 → 加流线 → 摆相机 → 出图。传统工具要求用户记住菜单路径和参数名。

这个项目验证一个命题：

> **复杂 3D 状态机能否被拆成模型可靠调用的接口？**

三个设计支点：

1. **只认 ID，不认坐标**：写操作前必须先读场景，工具层与 reducer 双重校验，幻觉空间被压到最小。
2. **状态即投影**：`SceneState` 是唯一真相源，three.js 只是它的投影；命令、撤销、给模型的摘要都从同一份状态推导。
3. **写必有证**：每个写操作返回 512×384 截图；Agent 循环用状态断言做自检，失败可修正。

<table>
<tr>
<td><img src="screenshots/shaded.png" alt="shaded model" /></td>
<td><img src="screenshots/three-view.png" alt="three view capture" /></td>
</tr>
<tr>
<td align="center">合成算例（默认，零下载）</td>
<td align="center">前/上/左三视图合成（1200×900）</td>
</tr>
</table>

---

## 快速开始

环境要求：**Node.js ≥ 20**、**pnpm ≥ 9**、桌面 Chrome/Edge。

```bash
pnpm install
pnpm dev
```

`pnpm dev` 会依次：

1. 构建 `protocol` / `viewer` / `mcp-server`；
2. 启动 `tsc -b --watch`（协议与渲染库热构建）；
3. 启动 Vite（`http://127.0.0.1:5173`）；
4. 启动 WebSocket Bridge + Agent（`ws://127.0.0.1:8765`，只绑回环）；
5. 打开带本地 token 的浏览器地址；默认启动一个独立的可远程调试 Chrome/Edge，供 browser computer-use 使用（`SCENEPILOT_CUA=0` 可关闭）。

终端会打印类似：

```text
URL      http://localhost:5173/?token=scenepilot-dev-token
WS       ws://127.0.0.1:8765
Modes    mock · replay
```

> token 也会写入 `.scenepilot-dev.json`（已加入 .gitignore），仅用于本地开发。开发模式使用固定 token（`SCENEPILOT_TOKEN` 可覆盖），这样 tsc watch 重启 Bridge 时已打开的页面仍能重连；Bridge 只绑定 `127.0.0.1`。
> 如果浏览器没有自动打开，复制终端里的 URL 手动访问即可。

### 启用 DeepSeek

```bash
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY
pnpm dev
```

```dotenv
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash
```

重启后顶栏的 **DeepSeek** 模式会亮起。未配置 Key 时默认 Mock，不会白屏、不会卡住。

`deepseek-flash` 是多模态模型（Vision ✓；`deepseek-v4-pro` 不支持看图）。写操作与 `view_capture` 返回的截图会以 `image_url` 内容块随工具结果回灌给模型，模型能直接看图核对；截图按 512×384 / `detail: low` 发送。

### Browser-scoped computer-use

DeepSeek 模式除 12 个 MCP 工具外，还会得到一个内部通用工具 `computer_use`：

- 动作：`screenshot`、`click`、`double_click`、`right_click`、`move`、`type`、`key`、`scroll`、`drag`、`wait`；
- 首次必须 `action=screenshot`；坐标 x/y 使用最近一张截图的像素坐标；截图可能是设备像素，宽高以返回 image / screenshot 为准，工具按截图与视口比例换算；`scroll` 支持大 `deltaY`（例如 3000–5000）或 `repeat` 批量滚动，适合大幅缩放；
- 每次动作后自动返回新截图 + `SceneState` 摘要，模型可以像人一样看界面、点击、输入、滚动、拖拽、修正；
- 默认在受控页面中注入**合成 AI 光标**（箭头移动 + 点击涟漪），让人能直观看到 computer-use 正在操作哪里；它不是 Windows 系统鼠标指针，`SCENEPILOT_CUA_CURSOR=0` 可关闭；
- 截图使用 CDP 直连 `Page.captureScreenshot`，而不是 Playwright `page.screenshot`（后者在 Chromium 上会造成约 250ms 的整页合成闪动）；
- 启用 computer-use 的 DeepSeek 任务有 24 步 / 16 次 LLM 调用预算（普通 domain 任务仍为 12 步 / 8 次）；
- 通过 Playwright CDP 控制 `pnpm dev` 启动的可控 Chrome，不关闭用户窗口；按 Bridge 会话匹配当前对话页；
- 仅限浏览器页面内，不是 OS 级桌面控制；外部 MCP 客户端仍只看到 12 个 domain tools。

```dotenv
SCENEPILOT_CUA=1             # 0 = 关闭 browser computer-use
SCENEPILOT_CDP_PORT=9222     # pnpm dev 启动的 Chrome 远程调试端口
SCENEPILOT_CUA_CURSOR=1      # 0 = 不显示合成 AI 光标
# SCENEPILOT_CDP_URL=http://127.0.0.1:9222  # 复用已有的 CDP 浏览器
```

![DeepSeek browser computer-use](screenshots/cua-chat.png)

> computer-use 只依赖页面截图与通用鼠标键盘，模型仍可能出现坐标误点或漏看隐藏状态；当前未做逐动作人工确认，生产使用前应加白名单/确认策略。

**常见错误：`BRIDGE_UNAVAILABLE: ECONNREFUSED 127.0.0.1:9222`**

普通 Chrome 标签页没有远程调试端口，不能被 `computer_use` 控制。原因：

- `computer_use` 通过 Chrome DevTools Protocol（CDP）的 HTTP/WebSocket 端点发送 `Page.captureScreenshot` / `Input.*`。CDP 端点只在浏览器**启动时**带 `--remote-debugging-port` 或 `--remote-debugging-pipe` 才会创建；普通启动的 Chrome/Edge 没有这个端点，外部程序无法给已经运行的标签页事后“打开”它。
- Chrome/Edge 136+ 出于安全限制，**默认用户数据目录不允许远程调试**，必须搭配非默认的 `--user-data-dir`。所以 `pnpm dev` 会启动一个独立 profile（`.tmp/cua-chrome-profile`）的可控窗口，它不能接管你日常 Chrome 里的标签页。见 [Chrome 远程调试安全变更](https://developer.chrome.com/blog/remote-debugging-port)。
- Bridge 支持多页面会话（每个页面有独立 `sessionId`，默认上限 16 个），但 `computer_use` 仍会按当前对话页的 `sessionId` 在 CDP 浏览器里找页面。普通标签页里的对话在 CDP 浏览器里不存在，即使 CDP 端口可用也找不到。

解决方式（按推荐顺序）：

1. 使用 `pnpm dev` **打开的那个专用 Chrome/Edge 窗口**，并在该窗口里发起对话；普通 Chrome 里的 ScenePilot 标签页可以保留并使用自己的会话，但它的对话不会被 `computer_use` 控制；
2. 如果专用窗口被关闭，运行 `pnpm cua:browser` 重新打开；
3. 使用自己的可远程调试浏览器（必须是独立 profile）：先启动下面这个 Chrome，再启动 `pnpm dev`，并设置 `SCENEPILOT_CDP_URL`：

   ```powershell
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" `
     --remote-debugging-port=9222 `
     --remote-debugging-address=127.0.0.1 `
     --user-data-dir="$env:USERPROFILE\chrome-cua-profile" `
     --no-first-run --no-default-browser-check
   ```

   ```dotenv
   SCENEPILOT_CDP_URL=http://127.0.0.1:9222
   ```

   不要指向默认的 `%LOCALAPPDATA%\Google\Chrome\User Data`（136+ 会被忽略）；需要书签/扩展可在新 profile 里登录 Chrome 同步或重新安装。任何位于该 CDP 浏览器里的 ScenePilot 标签页都可被控制，不一定必须是 `--app` 窗口，但必须是当前持有 Bridge 会话的那个页面；
4. 不需要 browser computer-use 时，在 `.env` 设 `SCENEPILOT_CUA=0`；12 个领域工具不依赖 CDP，普通标签页照常使用；
5. 如果必须控制**默认 Chrome 里已经打开的当前标签页**，只能通过浏览器扩展（`chrome.debugger` / `chrome.tabs` 等）桥接；当前项目未内置该扩展。企业策略 `RemoteDebuggingAllowed` 可在受管设备上放开默认 profile 的远程调试，但会削弱浏览器安全性，不建议作为日常方案。

实测（真实 `deepseek-flash`）：模型在 DeepSeek 模式调用 `computer_use(screenshot)`，再按截图像素坐标点击界面并查看新截图，工具卡片与执行轨迹均正常显示，最终按实际画面/状态回答；无需额外的「语义 UI」工具。

另外实测了「将模型缩小到只有几个像素大小」：模型滚动画布把相机距离从约 7.6m 拉到 2094m，约 5–6 步完成（不再触发 STEP_LIMIT）；为此把 OrbitControls 最大拉远距离放宽到 `radius*500`，并把相机远裁剪面放到 `radius*2000`。

![CUA shrink task](screenshots/cua-shrink.png)

---

## 三种运行模式

| 模式 | 实现 | 用途 | 是否需要 Key |
| --- | --- | --- | --- |
| **Mock** | 规则解析器 + 场景 digest 动态规划 | 离线演示、CI、24 条可复现评测 | 否 |
| **DeepSeek** | `deepseek-flash` 多模态 function calling（截图回灌）+ browser computer-use + 手写 Agent loop | 真实自然语言主演示 | 是 |
| **Replay** | 读取 `traces/*.jsonl`，回放工具调用序列 | 演示兜底、回归 | 否（需先跑一次） |

Mock 不是降级方案，而是产品的一部分：它保证 demo 永远不会因为网络/额度挂掉，也让系统正确性进入 CI。

### 可以试着说

- `看压力系数，turbo 色带，范围 -1 到 1，y=0 切一刀，加流线，出三视图`
- `只看机身，隐藏机翼，左前 45 度，出 1920×1080 的图`
- `读取机身压力系数的探针值`
- `这个模型有几个实体？有哪些场？`
- `生成压力云图报告：turbo ±1，前/上/左三视图`
- `先截图看看现在的界面，告诉我当前显示的是什么场、有哪些色带选项`
- `帮我把控制台的“只看机身”按钮点一下，再截图确认`

底部 **执行轨迹** 会实时显示每次工具调用的名称、入参、返回、耗时与修订号；右侧对话中每个工具卡片都可展开查看截图。

---

## 工具契约

命名统一 `snake_case`（部分 MCP 客户端拒绝点号，见架构文档 AD-07）。P0 共 12 个：

| # | 工具 | 入参（摘要） | 返回 | 类型 |
| --- | --- | --- | --- | --- |
| 1 | `scene_describe` | `detail?`, `page?` | 实体/包围盒/字段/显示状态（分页） | read |
| 2 | `scene_find` | `nameLike?`, `type?`, `field?` | 匹配实体 id（≤20） | read |
| 3 | `scene_set_visibility` | `ids[]`, `visible` | 新状态 + 截图 | write |
| 4 | `camera_set` | `preset?`, `target?`, `fitAll?` | 相机 + 截图 | write |
| 5 | `camera_animate` | `preset?`, `target?`, `durationMs?` | 完成信号 + 截图 | write |
| 6 | `field_list` | `scope?` | `[{name, dimension, min, max, unit}]` | read |
| 7 | `field_show` | `name`, `colormap?`, `range?`, `component?`, `visible?` | 生效参数 + 截图 | write |
| 8 | `slice_set` | `enabled`, `axis?`, `position?` | 切面状态 + 截图 | write |
| 9 | `streamlines_configure` | `enabled`, `width?`, `speed?`, `color?` | 状态 + 截图 | write |
| 10 | `probe_query` | `entityId`, `field`, `screenPoint?` | `{value, unit, worldPoint}` | read |
| 11 | `view_capture` | `width?`, `height?`, `views?` | PNG（单张或合成） | read |
| 12 | `report_compose` | `title`, `views?`, `includeProbes?` | HTML 文件 + PNG | write |

> 外部 MCP 客户端看到的仍是上述 12 个工具。Web 内置的 DeepSeek Agent 额外拥有内部工具 `computer_use`（浏览器截图/点击/输入），不计入 12 工具契约；它的截图也随工具结果回灌给多模态模型。

设计原则（完整版见 `docs/PRD.md` §6 与 `docs/ARCHITECTURE.md` §8）：

- **先查后改**：写操作必须发生在一次读操作之后。
- **写必有证**：写工具自动附带 512×384 证据截图。
- **失败可恢复**：错误返回 `{code, message, hint}`，`hint` 是给模型的下一步指令。
- **结果可节流**：单次返回 ≤ 1.2k token；大列表分页。
- **幂等分层**：支持 `requestId` 缓存最近 32 次结果。

JSON Schema 与示例的单一来源：`packages/protocol/src/tools/schema.ts`。

---

## 架构

```text
MCP Client (Claude Desktop / Cursor / CLI)
        │ stdio (JSON-RPC)
        ▼
apps/mcp-server ── tool registry ── agent loop ── DeepSeek / Mock / Replay
        │ WebSocket  ws://127.0.0.1:8765  (token auth)
        ▼
apps/web ── scene store ── viewer (three.js)
             │                  │
             └── protocol ◄─────┘   SceneState / Command / Digest
```

**依赖规则**（`node scripts/check-arch.mjs` 强制）：

- `protocol` 零依赖，不 import three / DOM / node:*；
- `viewer` 不依赖任何 app；
- `mcp-server` 不 import three / viewer，只认 Bridge 协议；
- Web 只通过 WebSocket Bridge 与 server 通信。

**一次工具调用的 7 步管线**：

```text
validate → preflight(BRIDGE_UNAVAILABLE 立即返回)
        → snapshot(写操作) → execute(browser apply command)
        → await frames → evidence capture → envelope
```

**Agent 循环**（手写，非 LangChain）：

- 默认最多 12 个工具步 / 8 次 LLM 调用；启用 browser computer-use 的 DeepSeek 任务放宽到 24 步 / 16 次 LLM 调用；
- 同一工具+参数出现 3 次自动中止（LOOP_DETECTED）；
- 同一工具连续失败 2 次自动中止；
- 写操作后做状态断言自检，不通过则提示模型修正；
- DeepSeek 模式可用 `computer_use`：截图 → 通用 UI 动作 → 新截图，循环内同样受步数/重复调用/连续失败限制；
- 全程写 `traces/<timestamp>-<task>.jsonl`，可直接 Replay。

---

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 一条命令启动全部（Vite + Bridge + Agent + watch），并打开可控 Chrome |
| `pnpm cua:browser` | 重新打开 computer-use 专用 Chrome 窗口（不重启 dev） |
| `pnpm build` | 构建库与 Web 静态产物 |
| `pnpm typecheck` | 全仓 TypeScript 检查 |
| `pnpm lint` | IP 合规 + 架构依赖检查 |
| `pnpm test` | Vitest 单元/集成测试（protocol、store、Bridge、Agent、MCP、12 工具契约） |
| `pnpm test:tools` | 只跑 12 个工具的 50 条契约用例 |
| `pnpm eval` | Mock 模式跑 24 条系统评测，输出 `reports/eval.md` |
| `pnpm smoke` / `pnpm mcp:smoke` | 直连 12 个工具 + 断连快失败检查 |
| `pnpm e2e` | 真实 Chrome 验收（需先 `pnpm dev`；见下） |
| `pnpm mcp` | 构建并启动 MCP Server（终端 TTY 下自动跳过 stdio） |

> 12 个工具的逐项手工验收步骤与预期结果见 [`docs/TOOL_TEST_CASES.md`](docs/TOOL_TEST_CASES.md)。

---

## 评测结果

**系统评测**（MockPort + SimulatedBridge，复用生产 reducer / 工具管线 / Agent loop；非 GPU）：

| 指标 | 结果 | 目标 |
| --- | --- | --- |
| 24 条指令成功率 | **24/24 · 100%** | ≥ 85% |
| 平均工具步数 | **2.21** | ≤ 6 |
| 中位耗时 | 24ms | — |
| P95 耗时 | 97ms | ≤ 30s |

完整明细：[`reports/eval.md`](reports/eval.md)。用例覆盖 A 查询 6 条、B 显示 6 条、C 后处理 8 条、D 复合 4 条。

> 该层验证的是协议、状态机、错误处理、Mock 编排；真实 GPU 渲染与真实 LLM 行为由浏览器 E2E 与手动模型评测覆盖。

```bash
pnpm eval
# Success 100.0% (24/24) · avg 2.21 steps
```

---

## 浏览器 E2E

`pnpm e2e` 使用 `playwright-core` 连接系统 Chrome（不下载浏览器），验证：

- WebGL canvas 非空，`viewer.capture` 返回合法 PNG；
- GPU 拾取命中实体，hover 高亮解析到实体，点击画布选中实体并创建探针；
- 场景树/相机预设按钮驱动 store 与 viewer；
- 真实 WebSocket Bridge 下执行 Mock 任务「只看机身」「显示全部实体」「压力云图 + 剖切 + 流线 + 三视图」；
- 对话工具卡片、执行轨迹、截图缩略图真实渲染；
- 无 JS 页面错误 / shader 编译错误。

```bash
# 终端 A
pnpm dev

# 终端 B
pnpm e2e
# 或连接已有 Chrome：
# SCENEPILOT_CDP_URL=http://127.0.0.1:9222 pnpm e2e
```

最近一次结果：PASS，4 实体 / 3 字段，GPU pick 命中、点击探针成功，`field=PressureCoefficient turbo`，`slice=y=0`，streamlines 开启，9 个工具卡片、8 条轨迹、6 张截图缩略图。

> 截图由 headless Chrome + SwiftShader 渲染，顶部 FPS 数值不代表真实 GPU 性能。

## 交互高亮

hover 与选中都是**部件级（part-level）**高亮：例如 hover/select `leftWing` 时，只为 leftWing 的几何叠加半透明高亮，其他部件保持原色；不会整机高亮，也不是单个三角面高亮。

- hover：青色半透明 overlay + 指针变为 pointer
- 选中：橙色半透明 overlay，并写入 `SceneState.selection` 持久化
- 实现：复用实体几何的独立 overlay mesh（`packages/viewer/src/scene/partHighlight.ts`），不改实体材质、不重建几何
- 点击仍由 GPU ID pass 精确命中部件；hover 用节流 raycast，避免 pointermove 触发 `readPixels`

| Hover leftWing（青色） | 选中 leftWing（橙色） |
| --- | --- |
| ![hover highlight](screenshots/hover.png) | ![selection highlight](screenshots/selected.png) |

之前出现的蓝色/橙色方框是 `THREE.Box3Helper` 包围盒辅助线，现已移除。

---

## 接入 MCP 客户端

先构建：

```bash
pnpm build:libs
```

Claude Desktop / Cursor 配置示例（Windows 路径）：

```json
{
  "mcpServers": {
    "scene-pilot": {
      "command": "node",
      "args": ["D:/project-moyun/mini-3d-agent/apps/mcp-server/dist/cli.js"],
      "env": {
        "SCENEPILOT_TOKEN": "local-demo-token"
      }
    }
  }
}
```

- 设了 `SCENEPILOT_TOKEN` 后，浏览器打开 `http://localhost:5173/?token=local-demo-token`。
- 不设则每次启动生成随机 token，URL 打印在 MCP Server 的 stderr。
- 工具通过 stdio 暴露给模型，浏览器通过回环 WebSocket 受控；**server 不 import three，也不理解 mesh**。
- `SCENEPILOT_BRIDGE_PORT`、`SCENEPILOT_WEB_URL`、`DEEPSEEK_*` 均可在 `.env` 配置。

---

## 数据与真实模型

默认 **Synthetic 数据路径**（ADR-06）：程序化生成机身/机翼/尾翼几何 + 解析场函数，零下载、确定性、CI 友好。字段值来自 `packages/protocol/src/demo/synthetic.ts`，浏览器几何在 `apps/web/src/data/synthetic.ts` 生成。

可选 **真实 glTF 路径**：把公开算例转换为标准 glTF 2.0 + sidecar 文件后，用 URL 参数加载：

```text
http://localhost:5173/?token=...&glb=model.glb&meta=scene.meta.json&fields=fields.json&bin=fields.bin&name=MyCase
```

数据契约：

```text
model.glb          # glTF 2.0（Z-up，米）
scene.meta.json    # entities / bounds / faceRange / mesh 映射
fields.json        # 场元信息 + offsets
fields.bin         # Float32 平铺
```

没有引入私有格式。`data/` 下的数据由用户自行下载，不入库。

---

## 已知取舍与限制

P0 明确做了取舍，避免把“未实现”伪装成“已完成”：

- **自检**：截图会回灌给多模态 `deepseek-flash`，模型可以看图核对；同时保留**确定性状态断言**（字段/范围/剖切/流线/显隐是否真的生效）作为硬校验。视觉判断不可单测、也可能误判，因此只作为补充纠错，不替代断言。
- **面级 Top-N**：12 工具契约里的 `probe_query` 是实体级探针；“找出压力最大的 5 个面”需要额外的面级查询工具，未在 P0 内，Mock 会明确请求澄清。
- **拾取**：GPU ID pass 负责实体级拾取（离屏 ID RT + readPixels），命中后只对命中的 mesh 做一次局部 raycast 得到面号与世界坐标；没有对整个场景做 raycast。
- **截图**：通过临时调整 renderer 尺寸 + `drawImage` 输出，避免 `preserveDrawingBuffer` 的性能代价，支持 2K 导出；未使用离屏 RT 回读。
- **多视图**：竖版 tile 会额外拉远相机避免水平裁切，构图不是严格的正交三视图。
- **computer-use**：browser-scoped，通过 Playwright CDP 控制 `pnpm dev` 启动的可控 Chrome；依赖远程调试端口，不是 OS 级桌面控制。外部 MCP 客户端不暴露 `computer_use`。当前没有逐动作人工确认/控件白名单，真实 DeepSeek 仍可能误点坐标或漏看隐藏状态；生产使用前应补安全确认。
- **P1 未做**：等值线、时间帧、LoD、标注、视图存 URL、撤销工具；未做多模型适配层（按要求只接 DeepSeek）。
- **性能**：合成算例约 1.1 万三角面；50 万/500 万面目标需要真实数据与 LoD，尚未验证。

更完整的 FR 对照见 [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md)。

---

## 合规

- 自有代码 **MIT**，第三方依赖与资源署名见 [`NOTICE`](NOTICE)。
- **零前公司代码/依赖/私有格式**：`node scripts/check-ip.mjs` 扫描 `apps/`、`packages/`、`scripts/`、配置与文档（设计文档本身说明约束，故豁免），并在 CI 中强制。
- 无用户数据、无遥测；Bridge 只绑 `127.0.0.1` 且 token 鉴权。
- 不使用任何私有文件扩展名；真实数据路径只接受公开 glTF 2.0 + JSON/Float32 sidecar。

---

## 目录结构

```text
scene-pilot/
├── apps/
│   ├── web/                 # 画布 + 场景树 + 对话 + 轨迹 + WS 客户端
│   └── mcp-server/          # 12 工具 + WS Bridge + Agent loop + DeepSeek/Mock/Replay
├── packages/
│   ├── protocol/            # 零依赖契约：State / Command / reducer / schema / errors
│   ├── viewer/              # three.js 内核：场云图 / 剖切 / 流线 / GPU 拾取 / 截图
│   └── eval/                # 24 条评测 + SimulatedBridge + 浏览器 E2E
├── scripts/
│   ├── dev.mjs              # 一键开发启动器
│   ├── check-ip.mjs
│   └── check-arch.mjs
├── screenshots/             # README / 演示截图
├── reports/                 # eval.md / eval.json
├── docs/                    # PRD / ARCHITECTURE / IMPLEMENTATION
├── .env.example
├── LICENSE
└── NOTICE
```

---

## 技术栈

- **three.js 0.187**：场云图（`onBeforeCompile` + 256×1 LUT）、GPU ID pass、clipping plane、Line2 流线、按需分辨率截图。
- **TypeScript 5.9**：全仓 strict，`protocol` / `viewer` / `mcp-server` 为 composite 项目引用。
- **Vite 8 + 原生 DOM/CSS**：无前端框架，降低评审阅读成本。
- **MCP TypeScript SDK 1.32**：stdio transport。
- **DeepSeek `deepseek-flash`**：OpenAI 兼容多模态 function calling（图像 + 工具调用），手写适配与循环。
- **Vitest 5**：协议不变量、store、Bridge、Agent、MCP 协议。
- **Playwright Core**：系统 Chrome only，不下载浏览器驱动。

---

## License

MIT © 2026 刘勇
