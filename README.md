# 项目批量导入（PingCode Nexus 插件）

将客户提供的 Excel 项目计划表批量转换为 PingCode 项目、项目计划（阶段/里程碑）与工作项。

- **应用 ID**：`0c830a20-a97b-4517-8347-79dc9a376da7`
- **版本**：1.0.0
- **运行时**：PingCode Nexus 平台（公有云，Development 环境）
- **目标站点**：企业自有 PingCode 站点（开发/验证环境）
- **代码规模**：约 2,000 行（后端 97 行 / 主前端 1,171 行 / 解析层 312 行 / 设置页 192 行）

---

## 1. 需求背景

客户侧存在大量以 Excel 维护的项目计划表（单客户规模约 100–200 份），每份表包含项目基本信息、阶段划分、任务列表、责任人、计划排期与层级缩进。人工在 PingCode 中逐个项目、逐条任务录入不可行。

插件的目标是把「一份 Excel」映射为「一个 PingCode 项目」，一次性完成：项目创建 → 项目计划（阶段/里程碑）→ 工作项（含父子关系、责任人、排期）→ 结果回读。

两份真实样表构成了整个解析层的设计依据：

| 样表 | 来源格式 | 关键特征 |
|---|---|---|
| 样表 A | MS Project 导出 | 3 个工作表（任务/资源/工作分配）；`大纲级别` 列表达层级；责任人在独立的工作分配表 |
| 样表 B | 手工维护 | 表头前有项目信息区；`类别` 列表达阶段；`1.1 / 1.2` 为阶段内平铺序号 |

---

## 2. 整体架构

### 2.1 架构总览

```
┌─────────────────────────────────────────────────────────────────┐
│                        PingCode 站点                             │
│                                                                  │
│  左侧导航「项目批量导入」        管理后台 → 应用设置              │
│  （pcm:global:app:hub）        （pcm:global:app:setting）         │
│         │                              │                         │
│         ▼                              ▼                         │
│  ┌──────────────┐              ┌──────────────────┐              │
│  │  web/main    │              │  web/settings    │              │
│  │  五步导入向导 │              │  管理员白名单配置 │              │
│  └──────┬───────┘              └────────┬─────────┘              │
│         │                               │                        │
└─────────┼───────────────────────────────┼────────────────────────┘
          │                               │
          │ ① api.invoke                  │ ② invoke (resolver)
          │  以当前登录用户身份            │   管理员名单读写
          ▼                               ▼
┌──────────────────────┐        ┌──────────────────────┐
│ PingCode REST API v2 │        │  后端 resolver        │
│ open.pingcode.com    │        │  ┌────────────────┐  │
│                      │        │  │ Nexus KVS      │  │
│ 项目模板 / 类型方案   │        │  │ pbi.admins.v1  │  │
│ 成员目录 / 项目      │        │  └────────────────┘  │
│ 工作项 / 阶段        │        │  仅此一项职责         │
└──────────────────────┘        └──────────────────────┘
```

**核心设计原则：业务数据零凭证、零代理。**

前端通过 `@pc-nexus/bridge` 的 `api.invoke` 以**当前登录用户身份**直接访问安装站点的 REST API。应用装到目标站点后，数据天然属于该站点，不需要企业令牌、不需要配置任何凭证，也不需要后端转发。后端 resolver 只承担一件本地无法完成的事：托管管理员白名单（KVS）。

这一原则是第二次重构确立的，原因见 §4.3。

### 2.2 扩展点选型

| 需求 | 选用扩展点 | 说明 |
|---|---|---|
| 左侧导航入口 | `pcm:global:app:hub` | 平台唯一可用的主导航独立应用入口，位于系统应用之后。**不是**可自定义的「导航最下方」位置 |
| 管理员配置页 | `pcm:global:app:setting` | 挂在应用详情导航下，标题「项目批量导入设置」。平台要求该扩展点必须声明 `pages` |

调研结论（供后续参考）：项目列表「新建项目」按钮旁、管理后台「更多」二级菜单，**均无公开扩展点**。原设计方案中「管理后台 → 更多 → 项目批量导入设置」的位置无法实现，只能退到应用设置页。

### 2.3 数据流分层

```
Excel 文件
   │ xlsx (SheetJS) 读取 → 二维数组
   ▼
parse.js   表头识别 → 列映射 → 行级解析 → 层级重建 → 阶段/里程碑判定
   │        （纯函数，不依赖网络，可在 Node 中单测）
   ▼
main.js    state：typeMaps / parentMaps / phaseMaps / phasePolicies / selectedKeys
   │        用户在第 2、3 步确认与调整
   ▼
buildPayload()  归一化为 { project, phases[], items[] }
   │
   ▼
runImportBatch()  串行写入 + 实时进度上报
   │            项目 → 成员 → 阶段 → 工作项 → PATCH 关联阶段 → 回读
   ▼
PingCode REST API v2
```

---

## 3. 业务流程：五步向导

| 步骤 | 名称 | 关键动作 |
|---|---|---|
| 1 | 上传计划文件 | 多选 `.xlsx/.xls/.xlsm`，浏览器内解析（文件不出本地） |
| 2 | 字段映射与数据校验 | 逐列确认目标字段，可重解析；编辑项目名称/标识/起止/负责人/成员 |
| 3 | 工作项类型映射 | 选项目类型 → 映射工作项类型 → 确认父工作项与所属阶段 → 批量调整 |
| 4 | 执行导入 | 勾选确认后写入，实时进度与日志 |
| 5 | 完成 | 回读结果，展示项目链接、阶段数、工作项数 |

步骤切换回到顶部；步骤内的调整操作（切换文件、工作表、字段映射、项目类型、导入方式）**保留滚动位置**；勾选与批量操作**不重建页面**（见 §6.3）。

---

## 4. 开发过程

### 4.1 阶段一：能力调研与可行性验证（2026-12-01 上午）

先做接口与平台能力核查，不做原型。结论如下，**全部通过真实企业账号实测**：

| 核查项 | 结论 | 性质 |
|---|---|---|
| 项目模板 | `GET /v2/pjm/project_templates` 返回 10 个模板：4 系统（Scrum / Kanban / Waterfall / Hybird）+ 6 自定义（含 IPD 芯片流程、交付项目管理模板） | 实测 |
| 模板与类型方案的关联 | `GET /v2/pjm/workitem_type_plans/{模板ID}/workitem_types` 可用，**流程模板 ID 与工作项类型方案 ID 一致** | 实测（非文档承诺） |
| 成员目录 | `GET /v2/directory/users` 返回 43 名成员 | 实测 |
| 批量能力 | 项目、工作项**仅支持单条创建**；迭代/发布有每批 100 条的批量接口，但本项目用不到 | 文档 + 实测 |
| 限流 | 公有云免费版 200 次/分钟；付费版 500 + 用户数×20；按路由默认 30 次/秒；429 读 `X-RateLimit-Retry-After` | 文档 |
| 运行限制 | UI Invoke 25 秒、其他调用 60 秒、内存/磁盘 512 MB、异步队列单次 180 秒 | 文档 |

**最关键的一个发现**：文档中找不到「项目阶段/项目计划」的列表与新建接口。进一步探查真实数据后确认——

> **阶段在 PingCode 数据结构中就是 `group = "plan"` 的工作项**，普通工作项通过 `phase_id` 引用它。

这条结论决定了整个「项目计划」的实现方式：新建阶段 = 创建 plan 类型的工作项；任务关联阶段 = `PATCH workitem.phase_id`。同时实测确认了两个约束：

- `POST /v2/pjm/workitems` **不支持** `phase_id`，必须先创建再 PATCH
- `phase_id` 仅在 `waterfall` / `hybrid` 项目类型下有效
- 创建项目时**不会**自动带出模板中的阶段

### 4.2 阶段二：交互原型（2026-12-01 下午）

单文件自包含 HTML，用 `state` 管理流程，硬编码真实账号读到的 10 个模板与对应类型清单，用于和客户确认交互。此阶段不接任何真实接口、不写入数据。

原型经过三轮迭代：
1. 初版 4 步 → 按反馈扩为 5 步（插入「工作项类型映射」）
2. 明确「工作项类型」与「阶段/里程碑计划」分离——阶段不作为可选工作项类型
3. 新增「项目类型」下拉，联动限定可选类型范围

视觉同时锁定为 PingCode 基准：主色 `#245bdb`、正文 `#333333`、次要文字 `#878484`、分割线 `#e8e9ea`、字号 11–20px、圆角 2/4px，写入 `项目批量导入_视觉基准.json` 作为后续所有页面的硬约束。

### 4.3 阶段三：Nexus 应用开发与两次架构调整

用 `javascript-custom-ui` 模板创建应用，后端 TypeScript + 双前端 Vite 构建。

**第一次架构（已废弃）**：后端用企业令牌直连 `open.pingcode.com`，凭证通过环境变量注入。

废弃原因是一个真实故障：

> 用户完成安装并在设置页把自己加入管理员名单后，主应用仍提示「尚未配置目标账号凭证」，无法进入。

根因有两层：

1. 开发者中心 `nexus variables set -e development` 配置的环境变量，**在站点安装后的运行环境中读不到**（站点侧环境变量独立）。`isConfigured()` 返回 false，触发前端凭证门禁。
2. 更根本的是**架构选择本身错误**：应用已安装到目标站点，`api.invoke` 天然以当前用户身份访问该站点数据，企业令牌是多余的一层。凭证门禁属于自己给自己制造的前置条件。

**第二次架构（现行）**：删除 `src/lib/pingcode.ts`（企业令牌客户端）、删除 `environment.variables`、删除 `external.fetch.backend`、删除 `configured` 门禁；业务调用全部迁至前端 `api.invoke`；后端精简为纯白名单 resolver。

迁移中踩到一个构建陷阱：`tsc` **不会清理** `outDir`。删除源码后 `dist/lib/pingcode.js` 仍会残留并被打进部署包。必须在 build 前 `rm -rf dist`。

### 4.4 阶段四：真实样表驱动的解析适配

用两份真实 Excel 跑解析，暴露 4 个只有真实数据才会触发的问题：

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 样表 A 解析出 59 条工作项，标题全是「是」 | MS Project 导出的「活动」列是布尔标志列（值恒为「是/否」），被 `title` 的强匹配命中，挤掉了真正的「名称」列 | 标题强匹配只保留 `任务项/任务名称/名称/标题`，「活动」降为弱匹配；表头识别改为**两轮扫描**（强关键字先锁定，弱关键字兜底） |
| 2 | 样表 B 项目名解析成「项目编号：」，成员名单成「总工时（天）」 | 表头区把「标签：值」写在同一单元格，原逻辑取右侧第一个非空单元格 | 优先取冒号后的内容，无冒号才回退取右邻单元格 |
| 3 | 样表 B 3 个阶段行整行丢失 | 阶段名写在「类别」列，「任务项」列为空，被当作空行跳过 | 标题为空时回退使用「类别」列 |
| 4 | 样表 A 责任人全部为空 | 主表无责任人列，责任人记录在独立的工作表「工作分配_表」 | 新增 `buildAssigneeIndex()`，跨工作表按任务名称建立「标题 → 责任人」索引并回填 |

修复后解析结果：样表 A 识别 59 条（2 个里程碑 + 57 条任务，层级 L1–L4）；样表 B 识别 20 条（3 个阶段 + 17 条任务，17 条全部关联到阶段）。

### 4.5 阶段五：真实写入联调

在企业测试站点用真实样表跑通完整写入链路（复用专用测试项目，避免产生无法清理的残留数据）：

```
新建阶段 3/3 → 新建工作项 17/17 → PATCH 关联阶段 17/17 → 带起止日期 17/17 → 回读一致，零错误
```

### 4.6 阶段六：交互缺陷修复

| 问题 | 根因 | 修复 |
|---|---|---|
| 头部与页脚显示一长串无意义域名 | Nexus 应用 iframe 运行在 `*.cdn.pingcodex.com`，`location.hostname` 取到的是 CDN 地址 | 全部移除；数据来源表述改为当前登录账号；项目/工作项链接改用 `router.navigate()`，顺带修复链接指向 CDN 的隐患 |
| 勾选复选框、改下拉后页面滚回顶部、下拉关闭、像刷新 | `render()` 每次重建整个 `#content` 并 `scrollTop = 0`，而勾选与批量操作都调用了 `render()` | 新增局部刷新函数组；勾选/全选/批量变更/取消选择只更新 `state` 与工具栏容器，**不重建表格**；调整类操作改用 `render({ keepScroll: true })` |
| 上传后无成功提示、停在第 4 步、进不了第 5 步 | 写入请求无超时保护。任一请求在 bridge 内挂起，`runImports` 会无限 `await`，页面停在原地且进度为 0、日志为「尚未执行。」。叠加单文件导入期间原本没有任何中间进度，用户无法区分「正在执行」与「已卡死」 | ① `apiJson` 加 `Promise.race` 超时（默认 30 秒）；② `runImportBatch` 增加 `onProgress` 回调，12 个环节实时上报；③ 执行中按钮显示「正在导入…」；④ 校验失败改为 `notify()` 就地提示并滚动到提示处，不重建页面 |

---

## 5. 关键技术实现

### 5.1 表头识别与列映射（`parse.js`）

```js
FIELD_RULES = [
  { target: "title",  keys: [...强匹配], weak: ["活动名称", "活动", "工作内容"] },
  { target: "start",  keys: ["预计开始日期", "开始时间", ...] },
  { target: "due",    keys: ["预计完成日期", "完成时间", ...] },
  { target: "level",  keys: ["大纲级别", "级别"] },
  { target: "category", keys: ["类别"] },
  ...
]
```

识别策略：扫描前 12 行，逐行对表头文字做匹配并计分（`title` 命中权重 3，其他权重 1），取最高分行为表头行。分两轮——先强关键字，再弱关键字兜底。

第 2 步允许用户手动覆盖任一列的映射，改动后调用 `applyColMap()` 重新解析，无需重新上传。

### 5.2 层级重建

两种信号，按优先级启用：

**信号一：`大纲级别` 列**（MS Project 标准导出）

```js
while (stack.length && stack[stack.length-1].level >= level) stack.pop();
const parent = stack[stack.length-1];
if (parent?.kind === "work") parentKey = parent.key;
stack.push({ key, level, kind });
```

同时从栈中反向查找最近的 `stage/milestone` 节点作为 `phaseKey`。

**信号二：WBS 编号 `1 / 1.1 / 1.1.1`**（兜底）

仅在**无** `大纲级别` 列、且序号列存在带点编号时启用，按点分深度入栈。

刻意规避的误判：样表 B 的 `1.1 / 1.2` 是阶段内平铺序号（不存在 `1` 级编号），不会产生父子关系；纯数字序号列（`1,2,3…`）完全不触发。

**未实现**：「父任务/子任务」之类的文字描述识别。无法稳定判断包含关系，强行解析会引入错误数据。对应的兜底方案是第 3 步批量操作行中的「变更父工作项」下拉。

### 5.3 阶段与里程碑判定

```js
if (/里程碑|⭐/.test(title)) return "milestone";
if (/阶段/.test(title) && (!hasLevelCol || level <= 1)) return "stage";
if (/阶段/.test(category) && !hasLevelCol) return "stage";
```

阶段行不进入工作项类型映射，只作为「阶段计划候选」，可选择 **新建 / 复用已有 / 不导入**。

### 5.4 导入执行链路（`runImportBatch`）

```
1) 项目        新建（POST /v2/pjm/projects）或定位已有项目
2) 项目成员    POST /v2/pjm/projects/{id}/members，失败不阻断
3) 类型方案    读取 plan 类工作项类型 ID
4) 阶段        复用已有 / 新建（POST workitems, type_id = plan 类型）
5) 工作项      POST workitems，parent_id 用已创建 ID（保证顺序）
6) 关联阶段    PATCH workitems/{id} { phase_id }（POST 不支持）
7) 回读        GET projects/{id} + GET workitems?project_id=，统计真实性
```

设计约束与取舍：

- **串行而非并发**：父子关系要求父项先创建、拿到 ID 才能建子项，串行是唯一稳妥顺序。副作用是单项目耗时随任务数线性增长，因此必须配进度上报。
- **单项目上限 80 条工作项**：受 Nexus UI Invoke 25 秒限制。超限时明确报错要求分批，而不是静默截断。
- **成员写入失败不阻断**：权限或成员状态可能不允许，但不应因此丢掉整个项目的任务数据。
- **每步都 `tick()`**：成功与失败分支各计一次，保证 `done/total` 单调递增。

### 5.5 批量操作（第 3 步）

表格左侧复选框列 + 表头全选（仅普通工作项可勾选）。勾选后标题行右侧出现操作区：

```
已选中 N 项 | 变更工作项类型… | 变更父工作项… | 变更阶段/里程碑… | 取消选择
```

三个下拉分别含「暂不设置父工作项」「暂不关联阶段」清空项。批量应用逻辑（`applyBulk`）：

```js
workRowsNow().forEach((r) => {
  if (!state.selectedKeys.has(r.key)) return;
  if (field === "parentMaps" && value === r.key) return;  // 父项不能是自身
  state[field][r.key] = value;
  syncRowSelect(r.key, cls, value);   // 只回写该行的 select.value
});
updateSummary();                       // 只更新底部计数
```

全程不调用 `render()`，不触碰其他 DOM。

### 5.6 权限模型

双层：

| 层 | 机制 |
|---|---|
| 站点层 | 应用安装时由组织管理员审核授权 scopes（见 §5.7） |
| 应用层 | 管理员白名单存于 Nexus KVS（`pbi.admins.v1`），`checkAccess` 校验 `context.user.id` 是否在名单内；不在名单则主应用显示拒绝页 |

名单由「项目批量导入设置」页维护，支持「将当前用户设为管理员」自助登记、从站点成员中挑选新增、移除。

### 5.7 权限作用域

```yaml
scopes:
  - pcp:storage:app             # KVS 白名单
  - pcp:read:account:personal   # /v2/myself 身份展示
  - pcp:read:global:team        # /v2/directory/users 成员目录
  - pcp:read:pjm:configuration  # 项目模板、工作项类型方案
  - pcp:read:pjm:project        # 项目列表与详情
  - pcp:write:pjm:project       # 创建项目、写入成员
  - pcp:read:pjm:workitem       # 工作项与阶段读取
  - pcp:write:pjm:workitem      # 创建工作项、PATCH phase_id
```

`content.styles: unsafe-inline` 用于允许内联样式（样式由单个 CSS 文件注入，部分动态宽高依赖内联写法）。

---

## 6. 目录结构与文件职责

```
project-batch-import/
├── manifest.yaml                 应用声明：扩展点、资源、函数、权限
├── package.json                  构建编排：tsc + 双前端
├── tsconfig.json                 strict 模式，nodenext
├── src/
│   ├── index.ts                  导出 handler（1 行）
│   └── resolvers/index.ts        管理员白名单 resolver（5 个函数）
├── web/
│   ├── main/                     主应用：五步导入向导
│   │   ├── index.html
│   │   ├── vite.config.js        base: "./"，端口 3100
│   │   └── src/
│   │       ├── main.js           流程编排、API 封装、导入执行、局部刷新
│   │       ├── parse.js          Excel 解析：表头识别、列映射、层级重建
│   │       └── styles.css        视觉实现（与设置页完全一致）
│   └── settings/                 设置页：管理员白名单
│       ├── index.html
│       ├── vite.config.js        端口 3101
│       └── src/{main.js, styles.css}
└── dist/                         后端构建产物（build 前需清理）
```

### 6.1 `main.js` 内部结构（按职责分组）

| 分组 | 函数 |
|---|---|
| API 封装 | `apiJson` / `apiAll` / `postJson` / `patchJson` / `dateField` |
| 数据读取 | `fetchTemplates` / `fetchMembers` / `fetchProjects` / `fetchWorkitemTypes` / `fetchPhases` |
| 导入执行 | `runImportBatch`（含 `onProgress`）/ `buildPayload` / `runImports` |
| 页面渲染 | `stepOne` … `stepFive` / `render` / `renderHead` / `renderSteps` / `renderFooter` |
| 局部刷新 | `refreshTypeHead` / `syncCheckAll` / `syncRowSelect` / `applyBulk` / `bindBulkBar` / `flashMessage` / `notify` |
| 事件绑定 | `bind`（统一入口，`render` 后重新绑定） |
| 启动 | `boot`（权限 → 身份 → 基础数据 → 首屏） |

### 6.2 状态模型

```js
state = {
  step, access, templates, types, members, projects, phases, files, activeFile,
  templateId, mode, existingProjectId,
  typeMaps,        // 行 key → 目标工作项类型 ID
  parentMaps,      // 行 key → 父工作项行 key（"none" 表示显式不设置）
  phaseMaps,       // 行 key → 阶段行 key（"none" 表示显式不关联）
  phasePolicies,   // 阶段行 key → new / reuse / skip
  phasePicks,      // 阶段行 key → 复用的已有阶段 ID
  memberMaps,      // "文件ID:人名" → 成员 ID
  selectedKeys,    // Set，批量操作选中行
  results, message, running, acknowledged,
}
```

`phaseMaps` / `parentMaps` 用 `undefined` 与 `"none"` 区分「用户未干预（走自动推断）」与「用户显式清空」，这是自动推断与手动覆盖能共存的前提。

### 6.3 渲染策略

```
render()                    → 重建 #content，scrollTop 归零（步骤切换、上传、执行完成）
render({ keepScroll: true })→ 重建 #content，保留 scrollTop（切换文件/工作表/映射/模板/模式/项目）
局部刷新                    → 不重建（勾选、批量变更、阶段处理方式切换）
```

局部刷新是后加的，原因是整页重建会丢失滚动位置、关闭正在操作的下拉，用户体验上等同于「页面刷新」。

---

## 7. 构建与部署

### 7.0 在新机器上从零跑通

本项目不含 `node_modules` 与 `dist`，解压后需本地重建。

**前置条件**

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **24.x**（≥ 24.0.0） | Nexus CLI 的 `engines` 要求 `>=24.0.0`；Node 22 会启动失败 |
| npm | 随 Node 提供 | 用于安装依赖与 CLI |
| PingCode 开发者账号 | 有目标应用的开发权限 | 下文 `nexus login` 需要 |

**步骤**

```bash
# 1) 安装 Nexus CLI（全局）
node -v                                  # 确认 v24.x
npm install -g @pc-nexus/cli@latest
nexus --version

# 2) 登录开发者账号（按提示粘贴令牌）
nexus login

# 3) 安装三层依赖（项目根 + 两个前端）
npm install
cd web/main && npm install && cd ../..
cd web/settings && npm install && cd ../..

# 4) 确认应用归属
nexus whoami                             # 账号需能操作 manifest.yaml 中的 app.id
```

> **关于 `nexus` 与 `nexus24`**：本文档后续命令写作 `nexus`。若本机存在多个 Node 版本、需要固定用 24 启动 CLI，可以用一层包装脚本指定 node 可执行文件路径，避免依赖 shell PATH。包装脚本本身不属于项目代码。

### 7.1 构建

```bash
rm -rf dist        # 必须：tsc 不清理 outDir，遗留文件会被打进部署包
npm run build      # tsc → 后端；web/main → 主应用；web/settings → 设置页
```

### 7.2 校验与部署

```bash
nexus lint                              # 代码规范与权限声明检查
nexus deploy -e development             # 部署（约 3 分钟）
nexus deploy list -e development        # 确认 Status = Success
nexus distribute -s <你的站点域名> -e development
```

### 7.3 站点安装

部署与分发完成后，应用出现在目标站点的 **管理后台 → 应用审核**，需由组织管理员点击「安装」并确认权限清单。CLI 无安装权限，此步骤无法自动化。

安装后：

1. 左侧导航出现「项目批量导入」
2. 首次使用需在「项目批量导入设置」中登记可用管理员（可点「将当前用户设为管理员」）
3. 建议同时开启「允许记录日志」，否则 `nexus logs` 无输出，线上问题无法定位

### 7.4 离线安装包

```bash
nexus packup    # 产出 project批量导入_1.0.0_<tag>.npk
```

适用于应用审核列表看不到分发记录的场景，改为「上传应用」安装。

---

## 8. 测试体系

因浏览器自动化工具在开发环境中不稳定（截图超限、DOM 快照返回空），测试改为在 Node 中直接执行**真实源码**，而非另写一套等价逻辑。

| 测试 | 方式 | 覆盖 |
|---|---|---|
| 解析层 | 直接调用 `parse.js`，输入两份真实样表 + 构造的 WBS 表 | 表头识别、4 个适配修复、大纲级别父子、WBS 三级父子、样表 B 不误判、纯数字序号不触发 |
| 渲染层 | `vm` 加载 `main.js`（剥离 import，注入桩），调用各 `stepXxx()` | 三态勾选渲染、批量选项完整性、各步骤无 CDN 域名、链接走 router |
| 直调逻辑 | 从源码切片，用 mock `api.invoke` 执行 | 分页参数、类型去重、时间戳转换、复用/新建两种导入路径、POST 不带 phase_id、PATCH 次数、超 80 条拒绝 |
| 端到端流程 | fake DOM 走完 1→5 步 | 每步进入条件、校验拦截、未确认不写数据、执行成功进第 5 步、重新导入复位、挂起请求超时转错误、实时进度与日志、就地提示不重建 |

关键结果：端到端 35/35、渲染与层级 37/37、直调逻辑 26/26，`nexus lint` 无问题。

写 fake DOM 桩时踩过的两个坑（供复现参考）：vm 上下文需显式注入 `clearTimeout`；`content.innerHTML` 赋值时要同步失效子元素缓存与事件 handler，否则 handler 会跨渲染累积、与真实浏览器行为不符。

---

## 9. 平台约束与已知限制

| 限制 | 影响 | 应对 |
|---|---|---|
| UI Invoke 25 秒、其他 60 秒 | 单项目工作项数量受限 | 上限 80 条，超出明确报错要求分批；200 份表需分批执行 |
| 项目/工作项仅单条创建 | 无法批量提速 | 串行 + 实时进度，避免用户误判卡死 |
| 无项目删除接口 | 联调数据无法自动清理 | 联调复用固定测试项目，残留需手动清理 |
| `phase_id` 仅 waterfall/hybrid 有效 | Scrum/Kanban 项目无法关联阶段 | 界面提示「阶段关联将在导入时跳过」 |
| 创建项目不带出模板阶段 | 「复用已有阶段」仅对已有项目可用 | 新建项目时阶段由插件显式创建为 plan 类工作项 |
| 企业令牌直连不可用 | 见 §4.3 | 改为前端 `api.invoke` |
| `location.hostname` 是 CDN 域名 | 展示与链接错误 | 改用 `router` 导航，不展示域名 |
| 管理后台「更多」无扩展点 | 无法复刻原设计的入口位置 | 退到 `pcm:global:app:setting` |
| 应用安装需人工审核 | 无法端到端自动化 | 明确交付步骤 |
| 日志默认关闭 | 线上问题无法从后台定位 | 安装后建议开启 |

---

## 10. 后续可扩展方向

1. **文字描述类层级识别**：识别「父任务/子任务」等显式标注。当前评估为不可靠未实现，批量「变更父工作项」作为兜底。
2. **Excel 分级显示/分组列**：部分导出格式用分组而非大纲级别表达层级，可作为第三类信号。
3. **导入回滚**：平台无删除接口，但可记录 `projectId` 与工作项 ID，在应用侧提供「撤销本次导入」的清理指引或逐条归档。
4. **失败重试**：当前失败项只记录不重试，可基于 `itemResults` 支持仅重试失败子集。
5. **字段扩展**：优先级、自定义属性、工时预估等尚未映射。

---

## 11. 交付物说明

### 11.1 本仓库内容

| 文件 | 说明 |
|---|---|
| `README.md` | 开发过程与架构说明 |
| `manifest.yaml` | 应用声明：扩展点、资源、函数、权限 |
| `src/` | 后端 resolver（管理员白名单） |
| `web/main/` | 主应用：五步导入向导 |
| `web/settings/` | 设置页：管理员白名单维护 |

`node_modules`、`dist`、`*.npk` 已由 `.gitignore` 排除，克隆后按 §7.0 重建。

### 11.2 未纳入仓库的配套材料

以下文件为开发期产物，未随源码提交，需要时用对应方式重新生成：

| 文件 | 生成方式 |
|---|---|
| `*.npk` 离线安装包 | `nexus packup` |
| 交互原型 HTML | 已被正式应用取代，历史归档 |
| 视觉基准 JSON | 已被 `web/*/src/styles.css` 中的实际取值取代 |
| 联调报告 JSON | 一次性验证产物 |
