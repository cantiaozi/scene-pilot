# ScenePilot

> 自然语言驱动的 Web 3D 后处理工作台 —— 对着 3D 画布说一句“把压力云图在 y=0 切一刀、叠流线、出三视图”，系统自己把操作执行完并把图交回来。

![ScenePilot UI](screenshots/ui.png)

ScenePilot 把 three.js 渲染能力拆成 **12 个模型可调用的 MCP 工具**，让 LLM 通过真实场景状态完成 CFD/CAE 后处理；内置对话 Agent 另带一个 **browser-scoped computer-use** 工具（截图 + 鼠标/键盘/滚动/拖拽），用于界面问答和长尾 UI 操作。项目完全从零实现，渲染层基于 `WebGPURenderer` + TSL（优先 WebGPU，不支持时自动回退 WebGL2），默认使用内置合成飞机 GLB 模型与解析场数据，`pnpm dev` 一条命令启动；对话任务由 DeepSeek 驱动，需要在 `.env` 配置 `DEEPSEEK_API_KEY`。

当前版本：**v0.2（P0 MVP）**。

---

## 目录

- [为什么做这个](#为什么做这个)
- [快速开始](#快速开始)
- [对话 Agent](#对话-agent)
- [工具契约](#工具契约)
- [架构](#架构)
- [常用命令](#常用命令)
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

环境要求：**Node.js ≥ 20**、**pnpm ≥ 9**、支持 WebGPU 的桌面 Chrome/Edge（浏览器/设备不支持 WebGPU 时会自动回退到 WebGL2）。

```bash
pnpm install
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY
pnpm dev
```

`.env` 中的 DeepSeek 配置：

```dotenv
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash
```

`pnpm dev` 会依次：

1. 构建 `protocol` / `viewer` / `mcp-server`；
2. 启动 `tsc -b --watch`（协议与渲染库热构建）；
3. 启动 Vite（`http://127.0.0.1:5173`）；
4. 启动 WebSocket Bridge + Agent（`ws://127.0.0.1:8765`，只绑回环）；
5. 打开带本地 token 的浏览器地址（普通 Chrome/Edge 即可；browser computer-use 在页面内执行，无需扩展或专用窗口）。

终端会打印类似：

```text
URL      http://localhost:5173/?token=scenepilot-dev-token
WS       ws://127.0.0.1:8765
Agent    DeepSeek (deepseek-flash)
```

> token 也会写入 `.scenepilot-dev.json`（已加入 .gitignore），仅用于本地开发。开发模式使用固定 token（`SCENEPILOT_TOKEN` 可覆盖），这样 tsc watch 重启 Bridge 时已打开的页面仍能重连；Bridge 只绑定 `127.0.0.1`。
> 如果浏览器没有自动打开，复制终端里的 URL 手动访问即可。
> 未配置 `DEEPSEEK_API_KEY` 时页面仍可打开和浏览场景，但对话会提示先配置 Key；对话 Agent 只使用 DeepSeek。

`deepseek-flash` 是多模态模型（Vision ✓；`deepseek-v4-pro` 不支持看图）。写操作与 `view_capture` 返回的截图会以 `image_url` 内容块随工具结果回灌给模型，模型能直接看图核对；截图按 512×384 / `detail: low` 发送。

### Browser-scoped computer-use

对话 Agent 除 12 个 MCP 工具外，还会得到一个内部通用工具 `computer_use`：

- 动作：`screenshot`、`click`、`double_click`、`right_click`、`move`、`type`、`key`、`scroll`、`drag`、`wait`；
- 首次必须 `action=screenshot`；坐标 x/y 使用最近一张截图的像素坐标；截图可能是设备像素，宽高以返回 image / screenshot 为准，工具按截图与视口比例换算；`scroll` 支持大 `deltaY`（例如 3000–5000）或 `repeat` 批量滚动，适合大幅缩放；
- 每次动作后自动返回新截图 + `SceneState` 摘要，模型可以像人一样看界面、点击、输入、滚动、拖拽、修正；
- 默认在受控页面中注入**合成 AI 光标**（箭头移动 + 点击涟漪），让人能直观看到 computer-use 正在操作哪里；它不是 Windows 系统鼠标指针，`SCENEPILOT_CUA_CURSOR=0` 可关闭；
- 截图由页面内用 html2canvas 合成 UI，并把 `viewer.capturePng` 的 3D 画面替换回对应的 canvas 位置；不依赖 CDP 或浏览器扩展；
- 启用 computer-use 的 DeepSeek 任务有 24 步 / 16 次 LLM 调用预算（普通 domain 任务仍为 12 步 / 8 次）；
- 动作由服务端通过 Bridge WebSocket 下发给**发起对话的那个页面**（按 `sessionId` 路由），在页面内用 DOM 事件/滚动/指针拖拽执行；普通标签页即可使用；
- 仅限浏览器页面内，不是 OS 级桌面控制；外部 MCP 客户端仍只看到 12 个 domain tools。

```dotenv
SCENEPILOT_CUA=1             # 0 = 关闭 browser computer-use
SCENEPILOT_CUA_CURSOR=1      # 0 = 不显示合成 AI 光标
```

![DeepSeek browser computer-use](screenshots/cua-chat.png)

> computer-use 只依赖页面截图与通用鼠标键盘，模型仍可能出现坐标误点或漏看隐藏状态；当前未做逐动作人工确认，生产使用前应加白名单/确认策略。

**常见错误：`BRIDGE_UNAVAILABLE`（连接失败 / 超时）**

`computer_use` 的动作通过 Bridge WebSocket 下发到**发起对话的那个页面**，并在页面内执行。出现连接失败通常意味着：

- 页面没有连上 Bridge（未使用带 token 的地址打开，或 Bridge 已重启）；
- 页面被关闭/刷新，`sessionId` 已失效；
- 模型发起动作后 20 秒（screenshot 30 秒）内页面没有响应。

处理方式：刷新当前标签页、确认顶栏显示“Bridge 已连接”，再重试；不需要 computer-use 时在 `.env` 设 `SCENEPILOT_CUA=0`，12 个领域工具照常可用。

说明：这是**页面内**操作，不是 OS 级桌面控制；浏览器要求“真实用户手势”的 API（下载、全屏、剪贴板、getDisplayMedia 等）无法通过合成事件触发。`drag` 对依赖 pointer capture 的控件（three.js OrbitControls）做了临时兼容处理。

实测（真实 `deepseek-flash`）：模型在真实对话中调用 `computer_use(screenshot)`，再按截图像素坐标点击界面并查看新截图，工具卡片与执行轨迹均正常显示，最终按实际画面/状态回答；无需额外的「语义 UI」工具。

另外实测了「将模型缩小到只有几个像素大小」：模型滚动画布把相机距离从约 7.6m 拉到 2094m，约 5–6 步完成（不再触发 STEP_LIMIT）；为此把 OrbitControls 最大拉远距离放宽到 `radius*500`，并把相机远裁剪面放到 `radius*2000`。

![CUA shrink task](screenshots/cua-shrink.png)

---

## 对话 Agent

对话任务由 **DeepSeek**（`deepseek-flash` 多模态 function calling）驱动：Agent 先读取场景状态，再调用 12 个领域工具或 browser computer-use，依据工具返回的真实状态与截图自检并修正。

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
apps/mcp-server ── tool registry ── agent loop ── DeepSeek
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

**渲染后端（WebGPU 优先）**：viewer 使用 `three/webgpu` 的 `WebGPURenderer` + TSL NodeMaterial。启动时 `await renderer.init()` 优先创建 WebGPU 后端；WebGPU 不可用或初始化失败时，three 自动回退到 WebGL2 后端，两条路径共用同一套 TSL 与场景代码，不切回旧的 `WebGLRenderer`/GLSL。实际后端可通过 `viewer.getBackend()` / `window.__scenepilot.backend` 查询，并显示在顶部模型标签中；WebGPU 与 WebGL2 都不可用时加载页会显示明确错误。诊断或验收时可使用 URL 参数 `?backend=webgl` 强制走 WebGL2 回退路径（默认始终 `auto`）。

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
- 对话 Agent 可用 `computer_use`：截图 → 通用 UI 动作 → 新截图，循环内同样受步数/重复调用/连续失败限制；
- 全程写 `traces/<timestamp>-<task>.jsonl`，方便排障与回归。

---

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 一条命令启动全部（Vite + Bridge + Agent + watch），并打开浏览器 |
| `pnpm build` | 构建库与 Web 静态产物 |
| `pnpm export:glb` | 重新导出内置合成飞机 GLB（`apps/web/public/models/synthetic-aircraft.glb`） |
| `pnpm typecheck` | 全仓 TypeScript 检查 |
| `pnpm lint` | IP 合规 + 架构依赖检查 |
| `pnpm test` | Vitest 单元/集成测试（protocol、store、Bridge、Agent、MCP、12 工具契约） |
| `pnpm test:tools` | 只跑 12 个工具的 50 条契约用例 |
| `pnpm smoke` / `pnpm mcp:smoke` | 直连 12 个工具 + 断连快失败检查 |
| `pnpm e2e` | 真实 Chrome 验收（需先 `pnpm dev`；见下） |
| `pnpm mcp` | 构建并启动 MCP Server（终端 TTY 下自动跳过 stdio） |

> 12 个工具的逐项手工验收步骤与预期结果见 [`docs/TOOL_TEST_CASES.md`](docs/TOOL_TEST_CASES.md)。

---

## 浏览器 E2E

`pnpm e2e` 使用 `playwright-core` 连接系统 Chrome（不下载浏览器），验证：

- WebGPU/WebGL2 canvas 非空，`viewer.capture` 返回合法 PNG；脚本会报告实际渲染后端（默认优先 WebGPU；可用 `SCENEPILOT_FORCE_BACKEND=webgl pnpm e2e` 强制验收回退路径）；
- GPU 拾取命中实体，hover 高亮解析到实体，点击画布选中实体；
- 场景树/相机预设按钮驱动 store 与 viewer；
- 真实 WebSocket Bridge 连接与状态展示；
- 无 JS 页面错误 / shader 编译错误。

```bash
# 终端 A
pnpm dev

# 终端 B
pnpm e2e
# 或连接已有 Chrome：
# SCENEPILOT_CDP_URL=http://127.0.0.1:9222 pnpm e2e
```

该脚本只验证浏览器侧确定性能力；依赖真实 DeepSeek 的对话任务由手动模型评测覆盖。

> 无头环境可能使用 SwiftShader 或回退到 WebGL2，顶部 FPS 数值不代表真实 GPU 性能。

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

默认 **Synthetic 数据路径**（ADR-06）：内置飞机是标准 glTF 2.0 二进制模型 `apps/web/public/models/synthetic-aircraft.glb`，随 Web 静态资源发布，浏览器通过 `GLTFLoader`（`packages/viewer/src/scene/loader.ts` 的 `loadGlbModel`）加载。机身/机翼/尾翼几何仍由 `scripts/export-aircraft-glb.mjs` 离线程序化生成，可用 `pnpm export:glb` 重复导出；GLB 节点 extras 内嵌实体元数据，`asset.extras` 声明 `unit: m` / `upAxis: Z`。解析场函数来自 `packages/protocol/src/demo/synthetic.ts`，加载后在 `apps/web/src/data/synthetic.ts` 按顶点位置写入场属性，零外部下载、确定性、CI 友好。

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
- **面级 Top-N**：12 工具契约里的 `probe_query` 是实体级探针；“找出压力最大的 5 个面”需要额外的面级查询工具，未在 P0 内，Agent 会请求澄清。
- **拾取**：GPU ID pass 负责实体级拾取（TSL ID 材质 + 离屏 RenderTarget + 异步回读），命中后只对命中的 mesh 做一次局部 raycast 得到面号与世界坐标；没有对整个场景做 raycast。`Viewer.pick()` / `Viewer.probe()` 因此是异步 API。
- **截图**：渲染到离屏 output RenderTarget 并异步回读为 2D canvas（不依赖 WebGPU canvas 的 `drawImage` 保留行为），支持 2K 导出与三视图合成。
- **多视图**：竖版 tile 会额外拉远相机避免水平裁切，构图不是严格的正交三视图。
- **computer-use**：browser-scoped，动作经 Bridge WebSocket 在页面内执行（DOM 事件 / 指针拖拽 / html2canvas 截图），不需要浏览器扩展、CDP 远程调试端口或专用窗口，普通标签页即可使用；不是 OS 级桌面控制。外部 MCP 客户端不暴露 `computer_use`。当前没有逐动作人工确认/控件白名单，真实 DeepSeek 仍可能误点坐标或漏看隐藏状态；生产使用前应补安全确认。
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
│   │   └── public/models/   # 随静态资源发布的内置飞机 GLB
│   └── mcp-server/          # 12 工具 + WS Bridge + Agent loop + DeepSeek
├── packages/
│   ├── protocol/            # 零依赖契约：State / Command / reducer / schema / errors
│   ├── viewer/              # three.js 内核：场云图 / 剖切 / 流线 / GPU 拾取 / 截图
│   └── eval/                # 工具契约测试 + SimulatedBridge + 冒烟/浏览器检查
├── scripts/
│   ├── dev.mjs              # 一键开发启动器
│   ├── export-aircraft-glb.mjs # 内置飞机 GLB 导出脚本
│   ├── check-ip.mjs
│   └── check-arch.mjs
├── screenshots/             # README / 演示截图
├── reports/                 # 工具报告 / 浏览器检查截图（生成物）
├── docs/                    # PRD / ARCHITECTURE / IMPLEMENTATION
├── .env.example
├── LICENSE
└── NOTICE
```

---

## 技术栈

- **three.js 0.187（WebGPU 优先）**：`WebGPURenderer` + TSL NodeMaterial 场云图（256×1 LUT）、GPU ID pass、`ClippingGroup` 剖切、`Line2NodeMaterial` 流线、离屏 output target 截图；WebGPU 不可用时自动回退到 WebGL2 后端。
- **TypeScript 5.9**：全仓 strict，`protocol` / `viewer` / `mcp-server` 为 composite 项目引用。
- **Vite 8 + 原生 DOM/CSS**：无前端框架，降低评审阅读成本。
- **MCP TypeScript SDK 1.32**：stdio transport。
- **DeepSeek `deepseek-flash`**：OpenAI 兼容多模态 function calling（图像 + 工具调用），手写适配与循环。
- **Vitest 5**：协议不变量、store、Bridge、Agent、MCP 协议。
- **Playwright Core**：系统 Chrome only，不下载浏览器驱动。

---

## License

MIT © 2026 刘勇
