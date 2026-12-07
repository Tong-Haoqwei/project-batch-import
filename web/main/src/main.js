import { invoke, api, router, NavigationTarget } from "@pc-nexus/bridge";
import "./styles.css";
import { parseWorkbook, applyColMap, TARGET_FIELDS, FIELD_RULES } from "./parse.js";

const steps = ["上传计划文件", "字段映射与数据校验", "工作项类型映射", "执行导入", "完成"];
const state = {
  step: 0,
  access: null,
  templates: [],
  types: [],
  members: [],
  projects: [],
  phases: [],
  files: [],
  activeFile: 0,
  templateId: "",
  mode: "new",
  existingProjectId: "",
  typeMaps: {},
  parentMaps: {},
  phaseMaps: {},
  phasePolicies: {},
  phasePicks: {},
  memberMaps: {},
  selectedKeys: new Set(),
  acknowledged: false,
  running: false,
  results: [],
  message: "",
};

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function call(name, payload = {}) {
  try {
    return await invoke(name, payload);
  } catch (e) {
    throw new Error(e?.message || String(e));
  }
}

/* ───────── 以当前登录用户身份直接调用安装站点的 PingCode REST API ─────────
 * 应用已安装到目标站点，api.invoke 天然以当前用户身份访问该站点数据，
 * 无需企业令牌，也不需要任何凭证配置。 */
const JSONH = { "Content-Type": "application/json" };
/** 页面只展示当前登录账号，不展示运行时域名（iframe 运行在 CDN 域名下，展示出来是一串无意义字符）。 */
const accountLabel = () => state.access?.userName || "当前登录账号";
const projectPath = (id) => `/pjm/projects/${id}`;
const workitemPath = (sid) => `/pjm/workitems/${sid}`;
/** 站内导航链接：交给平台 router 处理，避免把 CDN 域名拼进地址。 */
const navLink = (kind, id, text) => `<a class="link" href="#" data-nav-kind="${esc(kind)}" data-nav-id="${esc(id)}">${esc(text)}</a>`;
async function navigateTo(kind, id) {
  try {
    await router.navigate({ target: kind === "project" ? NavigationTarget.Project : NavigationTarget.Workitem, id });
  } catch {
    location.href = kind === "project" ? projectPath(id) : workitemPath(id);
  }
}

/** 单次请求超时：bridge 调用若长时间不返回，转为明确错误而不是让页面无限等待（可由测试注入缩短）。 */
const apiTimeoutMs = () => Number(globalThis.__PBI_API_TIMEOUT_MS__) || 30000;

async function apiJson(path, options = {}) {
  let timer;
  const res = await Promise.race([
    api.invoke(path, options),
    new Promise((_, reject) => {
      const ms = apiTimeoutMs();
      timer = setTimeout(() => reject(new Error(`请求超时（${Math.round(ms / 1000)} 秒）：${options.method || "GET"} ${path}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data?.message || data?.error || (typeof data === "string" ? data : JSON.stringify(data));
    throw new Error(`PingCode API ${res.status}：${String(msg).slice(0, 300)}`);
  }
  return data;
}
const postJson = (path, body) => apiJson(path, { method: "POST", headers: JSONH, body: JSON.stringify(body) });
const patchJson = (path, body) => apiJson(path, { method: "PATCH", headers: JSONH, body: JSON.stringify(body) });

/** 取列表接口全部 values（v2 分页 page_index 从 0 开始，page_size 上限 100）。 */
async function apiAll(path, params = {}, cap = 1000) {
  const out = [];
  let page = 0;
  for (;;) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
    });
    q.set("page_index", page);
    q.set("page_size", "100");
    const data = await apiJson(`${path}?${q.toString()}`);
    const values = Array.isArray(data?.values) ? data.values : [];
    out.push(...values);
    if (values.length < 100 || out.length >= cap) break;
    page += 1;
    if (page > 20) break;
  }
  return out;
}

/** YYYY-MM-DD → v2 时间对象 {date: 十位时间戳, with_time: 0}；空值返回 undefined。 */
function dateField(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const ts = Math.floor(new Date(`${value}T00:00:00+08:00`).getTime() / 1000);
  return Number.isFinite(ts) ? { date: ts, with_time: 0 } : undefined;
}

async function fetchTemplates() {
  return (await apiAll("/v2/pjm/project_templates")).map((t) => ({
    id: t.id,
    name: t.name,
    type: t.type,
    isSystem: t.is_system === 1,
    description: t.description || "",
  }));
}
async function fetchMembers() {
  return (await apiAll("/v2/directory/users")).map((u) => ({
    id: u.id,
    name: u.name || "",
    displayName: u.display_name || u.name || "",
    email: u.email || "",
  }));
}
async function fetchProjects() {
  return (await apiAll("/v2/pjm/projects"))
    .filter((p) => !p.is_archived && !p.is_deleted)
    .map((p) => ({
      id: p.id,
      name: p.name,
      identifier: p.identifier,
      templateType: p.template_type,
      templateId: p?.template?.id || "",
      templateName: p?.template?.name || "",
    }));
}
async function fetchWorkitemTypes(templateId) {
  const rows = await apiAll(`/v2/pjm/workitem_type_plans/${templateId}/workitem_types`);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const t = r?.type;
    if (!t?.id || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push({ id: t.id, name: t.name, group: t.group || "" });
  }
  return out;
}
/** 复用已有阶段：阶段即 group=plan 的工作项 */
async function fetchPhases(projectId) {
  return (await apiAll("/v2/pjm/workitems", { project_id: projectId }))
    .filter((w) => w?.type?.group === "plan")
    .map((w) => ({ id: w.id, title: w.title, typeName: w?.type?.name || "", shortId: w.short_id || "" }));
}

/** 执行导入：创建项目 → 项目成员 → 阶段（新建/复用）→ 工作项 → 关联阶段 → 回读。
 *  onProgress(done, total, label) 用于实时上报进度，避免长时间无反馈。 */
async function runImportBatch(payload, onProgress) {
  const p = payload?.project || {};
  const phases = Array.isArray(payload?.phases) ? payload.phases : [];
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (!p.name || !p.identifier || !p.templateId || !p.templateType) {
    throw new Error("项目信息不完整：需要名称、标识、项目类型与流程模板。");
  }
  if (items.length > 80) {
    throw new Error(`单个项目一次最多导入 80 条工作项（当前 ${items.length} 条），请分批执行。`);
  }
  const errors = [];
  const memberCount = Array.isArray(p.memberIds) ? p.memberIds.length : 0;
  const total = 1 + memberCount + phases.length + items.length * 2 + 1;
  let done = 0;
  const tick = (label) => {
    done += 1;
    try {
      onProgress?.(done, total, label);
    } catch {
      // 进度回调异常不影响导入
    }
  };

  // 1) 项目
  const projectBody = {
    name: p.name,
    identifier: p.identifier,
    template_type: p.templateType,
    template_id: p.templateId,
    visibility: "private",
    description: p.description || "",
  };
  const start = dateField(p.start);
  const due = dateField(p.due);
  if (start) projectBody.start = start;
  if (due) projectBody.due = due;
  if (p.assigneeId) projectBody.assignee_id = p.assigneeId;

  let projectId = "";
  let projectTemplateType = p.templateType;
  let projectName = p.name;
  let projectIdentifier = p.identifier;
  if (p.existingProjectId) {
    const existing = await apiJson(`/v2/pjm/projects/${p.existingProjectId}`);
    projectId = existing.id;
    projectTemplateType = existing.template_type || p.templateType;
    projectName = existing.name || p.name;
    projectIdentifier = existing.identifier || p.identifier;
  } else {
    const project = await postJson("/v2/pjm/projects", projectBody);
    projectId = project.id;
  }

  tick(p.existingProjectId ? "已定位目标项目" : "已创建项目");

  // 2) 项目成员（失败不阻断导入）
  const memberResults = [];
  for (const mid of Array.isArray(p.memberIds) ? p.memberIds : []) {
    try {
      await postJson(`/v2/pjm/projects/${projectId}/members`, { member: { id: mid, type: "user" } });
      memberResults.push({ id: mid, ok: true });
    } catch (e) {
      memberResults.push({ id: mid, ok: false, message: e.message || String(e) });
    }
    tick("已处理项目成员");
  }

  // 3) plan 类工作项类型（用于新建阶段）
  let planTypeId = "";
  try {
    const rows = await apiAll(`/v2/pjm/workitem_type_plans/${p.templateId}/workitem_types`);
    const all = rows.map((r) => r?.type).filter(Boolean);
    const planType = all.find((t) => t?.group === "plan" && t?.name === "阶段") || all.find((t) => t?.group === "plan");
    planTypeId = planType?.id || "";
  } catch {
    // 类型读取失败时仍可复用阶段
  }

  // 4) 阶段：复用已有 / 新建（新建阶段 = 创建 group=plan 的工作项）
  const phaseMap = new Map();
  const phaseResults = [];
  for (const spec of phases) {
    if (spec.action === "reuse" && spec.phaseId) {
      phaseMap.set(spec.key, spec.phaseId);
      phaseResults.push({ key: spec.key, title: spec.title, action: "reuse", id: spec.phaseId });
      tick(`已复用阶段：${spec.title}`);
      continue;
    }
    const chosenTypeId = spec.typeId || planTypeId;
    if (!chosenTypeId) {
      phaseResults.push({ key: spec.key, title: spec.title, action: "new", id: "", error: "该模板无 plan 类工作项类型，无法新建阶段" });
      tick(`阶段跳过：${spec.title}`);
      continue;
    }
    try {
      const body = { project_id: projectId, type_id: chosenTypeId, title: spec.title };
      const s = dateField(spec.start);
      const d = dateField(spec.due);
      if (s) body.start = s;
      if (d) body.due = d;
      const created = await postJson("/v2/pjm/workitems", body);
      phaseMap.set(spec.key, created.id);
      phaseResults.push({ key: spec.key, title: spec.title, action: "new", id: created.id });
      tick(`已创建阶段：${spec.title}`);
    } catch (e) {
      phaseResults.push({ key: spec.key, title: spec.title, action: "new", id: "", error: e.message || String(e) });
      tick(`阶段失败：${spec.title}`);
    }
  }

  // 5) 工作项（按给定顺序创建，parent_id 用已创建 ID）
  const idMap = new Map();
  const itemResults = [];
  const needPhase = [];
  const canPhase = projectTemplateType === "waterfall" || projectTemplateType === "hybrid";
  for (const spec of items) {
    if (!spec.typeId) {
      itemResults.push({ key: spec.key, title: spec.title, id: "", shortId: "", error: "未选择目标工作项类型" });
      tick(`工作项跳过：${spec.title}`);
      continue;
    }
    try {
      const body = { project_id: projectId, type_id: spec.typeId, title: spec.title };
      if (spec.description) body.description = spec.description;
      if (spec.assigneeId) body.assignee_id = spec.assigneeId;
      const parentId = spec.parentKey ? idMap.get(spec.parentKey) : undefined;
      if (parentId) body.parent_id = parentId;
      const s = dateField(spec.start);
      const d = dateField(spec.due);
      if (s) body.start = s;
      if (d) body.due = d;
      const created = await postJson("/v2/pjm/workitems", body);
      idMap.set(spec.key, created.id);
      itemResults.push({ key: spec.key, title: spec.title, id: created.id, shortId: created.short_id || "" });
      tick(`已创建工作项：${spec.title}`);
      const phaseId = spec.phaseKey ? phaseMap.get(spec.phaseKey) : undefined;
      if (canPhase && phaseId) needPhase.push({ id: created.id, phaseId, title: spec.title });
    } catch (e) {
      itemResults.push({ key: spec.key, title: spec.title, id: "", shortId: "", error: e.message || String(e) });
      errors.push({ key: spec.key, title: spec.title, message: e.message || String(e) });
      tick(`工作项失败：${spec.title}`);
    }
  }

  // 6) 关联阶段：POST 不支持 phase_id，必须 PATCH
  const phaseLinks = [];
  for (const link of needPhase) {
    try {
      await patchJson(`/v2/pjm/workitems/${link.id}`, { phase_id: link.phaseId });
      phaseLinks.push({ title: link.title, ok: true });
      tick(`已关联阶段：${link.title}`);
    } catch (e) {
      phaseLinks.push({ title: link.title, ok: false, message: e.message || String(e) });
      tick(`关联阶段失败：${link.title}`);
    }
  }

  // 7) 回读真实结果
  let readback = null;
  try {
    const detail = await apiJson(`/v2/pjm/projects/${projectId}`);
    const wis = await apiAll("/v2/pjm/workitems", { project_id: projectId });
    readback = {
      project: {
        id: detail.id,
        name: detail.name,
        identifier: detail.identifier,
        templateType: detail.template_type,
        templateName: detail?.template?.name || "",
        url: projectPath(projectId),
      },
      phaseCount: wis.filter((w) => w?.type?.group === "plan").length,
      workitemCount: wis.filter((w) => w?.type?.group !== "plan").length,
      withPhaseCount: wis.filter((w) => w?.phase?.id).length,
      samples: wis.slice(0, 8).map((w) => ({
        title: w.title,
        typeName: w?.type?.name || "",
        phaseTitle: w?.phase?.title || "",
        url: workitemPath(w.short_id || ""),
      })),
    };
    tick("已回读结果");
  } catch (e) {
    readback = { error: e.message || String(e) };
    tick("回读失败");
  }

  return {
    ok: errors.length === 0,
    project: {
      id: projectId,
      name: projectName,
      identifier: projectIdentifier,
      url: projectPath(projectId),
      templateName: p.templateName || "",
      templateType: projectTemplateType,
    },
    members: memberResults,
    phases: phaseResults,
    items: itemResults,
    phaseLinks,
    errors,
    readback,
  };
}

function activeFile() {
  return state.files[state.activeFile] || null;
}
function currentTemplate() {
  return state.templates.find((t) => t.id === state.templateId) || null;
}
function allowedTypes() {
  return state.types.filter((t) => t.group !== "plan");
}
function stageType() {
  return state.types.find((t) => t.group === "plan" && t.name === "阶段") || state.types.find((t) => t.group === "plan") || null;
}
function typeLabel(t) {
  return { scrum: "Scrum", kanban: "Kanban", waterfall: "瀑布", hybrid: "混合" }[t] || t;
}
function stat(value, label) {
  return `<div class="stat"><div class="stat-value">${esc(value)}</div><div class="stat-label">${esc(label)}</div></div>`;
}
function banner(text, kind = "") {
  return `<div class="banner ${kind}"><span class="banner-dot"></span><span>${text}</span></div>`;
}
function fieldOptions(value) {
  return TARGET_FIELDS.map((x) => `<option value="${esc(x)}" ${x === value ? "selected" : ""}>${esc(x)}</option>`).join("");
}
function choices(options, value) {
  return options
    .map(([v, label]) => `<option value="${esc(v)}" ${String(v) === String(value) ? "selected" : ""}>${esc(label)}</option>`)
    .join("");
}

/* ───────────────────────── 头部与步骤 ───────────────────────── */
function renderHead() {
  const a = state.access;
  if (!a) {
    $("head-right").innerHTML = '<span class="tag">加载中</span>';
    return;
  }
  $("head-right").innerHTML = [
    `<span>${a.allowed ? "管理员：" + esc(a.userName || (a.userId || "").slice(0, 8)) : "未授权"}</span>`,
  ].join("");
}
function renderSteps() {
  $("steps").innerHTML = steps
    .map(
      (s, i) =>
        `<div class="step ${i === state.step ? "current" : i < state.step ? "done" : ""}"><span class="step-num">${i < state.step ? "✓" : i + 1}</span><span class="step-label">${esc(s)}</span>${i < steps.length - 1 ? '<span class="step-line"></span>' : ""}</div>`
    )
    .join("");
}
function renderFooter() {
  const back = state.step > 0 && !state.running ? '<button class="btn" id="back">上一步</button>' : "";
  let left = "";
  let right = "";
  if (state.step === 0) right = '<button class="btn primary" id="next">下一步</button>';
  if (state.step === 1 || state.step === 2) right = `${back}<button class="btn primary" id="next">下一步</button>`;
  if (state.step === 3) right = `${back}<button class="btn primary" id="run" ${state.running ? "disabled" : ""}>${state.running ? "正在导入…" : "执行导入"}</button>`;
  if (state.step === 4) right = '<button class="btn primary" id="restart">重新导入</button>';
  $("footer-left").innerHTML = left;
  $("footer-right").innerHTML = right;
}

/* ───────────────────────── 第 1 步：上传 ───────────────────────── */
function stepOne() {
  return `<div class="section-head"><h2 class="section-title">上传计划文件</h2><span class="section-note">支持 .xlsx / .xls，可多选</span></div>
<div class="panel"><div class="panel-body">
  <input class="input" type="file" id="file-input" accept=".xlsx,.xls,.xlsm" multiple aria-label="选择项目计划表" />
  <div class="source-val" style="margin-top:8px;line-height:1.7">按表头文字自动识别「工作项标题 / 描述 / 起止 / 责任人 / 大纲级别 / 类别」等列；识别结果可在下一步逐项调整。表头之前的项目信息（名称、编号、起止、成员名单）一并读取。</div>
</div></div>
<div class="section-head"><h2 class="section-title">已解析文件</h2><span class="section-note">共 ${state.files.length} 份</span></div>
${
  state.files.length
    ? `<div class="grid two">${state.files
        .map(
          (f, i) => `<div class="file-card"><input type="checkbox" id="choose-${i}" data-file="${i}" checked disabled><label for="choose-${i}"><div class="filename">${esc(f.fileName)}</div><div class="fileinfo">${f.sheets.length} 个工作表 · 表头第 ${f.headerIdx + 1} 行<br>识别 ${f.rows.length} 条记录（阶段/里程碑 ${f.rows.filter((r) => r.kind !== "work").length} 条）</div></label><button class="text-btn" data-remove="${i}" aria-label="移除">移除</button></div>`
        )
        .join("")}</div>`
    : '<div class="panel"><div class="empty">尚未上传文件。请选择项目计划表。</div></div>'
}
<div class="actionbox">单份表按一个项目导入；约 200 份文件请分批执行，每次后端调用上限 80 条工作项（Nexus UI 调用 25 秒约束）。本页不会自动覆盖已有项目，也不会自动创建企业成员。</div>
<div class="message" id="message" role="status">${esc(state.message)}</div>`;
}

/* ───────────────────────── 第 2 步：字段映射 ───────────────────────── */
function memberTexts(file) {
  const set = new Set();
  file.rows.forEach((r) => {
    String(r.assigneeText || "")
      .split(/[、,，;；/\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .forEach((x) => set.add(x));
  });
  String(file.projectInfo.memberText || "")
    .split(/[、,，;；/\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .forEach((x) => set.add(x));
  return [...set];
}
function guessMember(text) {
  const t = String(text || "").trim();
  if (!t) return "";
  const exact = state.members.find((m) => m.displayName === t || m.name === t);
  if (exact) return exact.id;
  const partial = state.members.find((m) => (m.displayName || "").includes(t) || (m.name || "").includes(t));
  return partial ? partial.id : "";
}
function mappingTable(file) {
  const labels = Object.fromEntries(FIELD_RULES.map((r) => [r.target, r.label]));
  return file.columns
    .map((c) => {
      const current = Object.entries(file.colMap).find(([, idx]) => idx === c.index)?.[0] || "";
      const value = current ? labels[current] || "不导入" : "不导入";
      return `<tr><td class="source-val">${esc(c.letter)}</td><td>${esc(c.header || "（空表头）")}</td><td><select class="select field-map" data-col="${c.index}" aria-label="${esc(c.letter)} 列目标字段">${fieldOptions(value)}</select></td><td class="muted">${esc(c.header ? "按表头文字自动识别" : "该列无表头文字")}</td></tr>`;
    })
    .join("");
}
function stepTwo() {
  const f = activeFile();
  if (!f) return '<div class="empty">没有可映射的文件。</div>';
  const texts = memberTexts(f);
  const info = f.projectInfo;
  const issues = [];
  const workRows = f.rows.filter((r) => r.kind === "work");
  const conflict = workRows.find((r) => r.due && info.due && r.due > info.due);
  if (conflict) issues.push(["任务日期超出项目结束日期", `${conflict.title} 预计完成 ${conflict.due}，晚于项目结束 ${info.due}。`]);
  const multi = texts.filter((t) => /[、,，;；]/.test(t));
  if (multi.length) issues.push(["多人责任人需拆分", `${multi.join("、")} 含多个姓名；PingCode 原生负责人为单人，请在下方分别匹配。`]);
  const unmatched = texts.filter((t) => !state.memberMaps[`${f.id}:${t}`] && !guessMember(t));
  if (unmatched.length) issues.push(["成员未匹配", `${unmatched.join("、")} 未在当前账号成员中找到自动匹配，请手动选择。`]);
  if (f.headerIdx < 0) issues.push(["未识别到任务表头", "请检查表头行是否包含「名称 / 任务项」等字段。"]);

  return `${banner("<strong>映射建议，已读取真实表头：</strong>可逐列调整目标字段；调整后点「应用映射」重新解析数据行。人员、层级与阶段均由源表内容生成候选，需确认后才会写入。", "warning")}
<div class="stats">${stat(state.files.length, "份计划表")}${stat(f.sheets.length, "个工作表")}${stat(f.rows.length, "条源表记录")}${stat(workRows.length, "条工作项候选")}${stat(texts.length, "个待匹配人员")}</div>
<div class="toolbar"><div class="toolbar-left"><span class="field-label">当前计划表</span><select class="select" id="file-select" aria-label="选择计划表">${state.files
    .map((x, i) => `<option value="${i}" ${i === state.activeFile ? "selected" : ""}>${esc(x.fileName)}</option>`)
    .join("")}</select><span class="field-label">工作表</span><select class="select" id="sheet-select" aria-label="选择工作表">${f.sheets
    .map((s, i) => `<option value="${i}" ${i === f.activeSheet ? "selected" : ""}>${esc(s.name)}</option>`)
    .join("")}</select></div><button class="btn" id="apply-map">应用映射</button></div>
<div class="section-head"><h2 class="section-title">项目信息（写入目标项目）</h2><span class="section-note">来源：文件名与表头前的项目信息区</span></div>
<div class="panel"><div class="panel-body"><div class="grid two">
  <div><div class="field-label">项目名称</div><input class="input" id="p-name" value="${esc(info.name)}" /></div>
  <div><div class="field-label">项目标识（≤15 位，大写字母/数字/_/-）</div><input class="input" id="p-identifier" value="${esc(info.identifier)}" /></div>
  <div><div class="field-label">开始日期</div><input class="input" id="p-start" value="${esc(info.start)}" placeholder="YYYY-MM-DD" /></div>
  <div><div class="field-label">结束日期</div><input class="input" id="p-due" value="${esc(info.due)}" placeholder="YYYY-MM-DD" /></div>
  <div><div class="field-label">项目负责人（真实成员）</div><select class="select" id="p-assignee" style="width:100%"><option value="">不设置</option>${state.members
    .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.name)}</option>`)
    .join("")}</select></div>
  <div><div class="field-label">项目成员名单（源表）</div><input class="input" id="p-membertext" value="${esc(info.memberText)}" /></div>
</div></div></div>
<div class="section-head"><h2 class="section-title">字段映射</h2><span class="section-note">${esc(f.sheets[f.activeSheet]?.name || "")} · 表头第 ${f.headerIdx + 1} 行</span></div>
<div class="panel"><div class="table-wrap"><table><colgroup><col style="width:10%"><col style="width:30%"><col style="width:28%"><col style="width:32%"></colgroup><thead><tr><th>列</th><th>源表表头</th><th>目标字段 / 处理</th><th>说明</th></tr></thead><tbody>${mappingTable(f)}</tbody></table></div></div>
<div class="section-head"><h2 class="section-title">成员匹配</h2><span class="section-note">映射到当前账号真实成员，不自动创建账号</span></div>
<div class="panel"><div class="table-wrap"><table><colgroup><col style="width:34%"><col style="width:33%"><col style="width:33%"></colgroup><thead><tr><th>源表姓名</th><th>目标成员</th><th>匹配状态</th></tr></thead><tbody>${
    texts.length
      ? texts
          .map((t) => {
            const key = `${f.id}:${t}`;
            const val = state.memberMaps[key] || guessMember(t);
            return `<tr><td>${esc(t)}</td><td><select class="select member-map" data-key="${esc(key)}"><option value="">不导入该人员</option>${state.members
              .map((m) => `<option value="${esc(m.id)}" ${m.id === val ? "selected" : ""}>${esc(m.displayName || m.name)}${m.email ? "（" + esc(m.email) + "）" : ""}</option>`)
              .join("")}</select></td><td class="${val ? "blue" : "muted"}">${val ? "已匹配" : "未匹配，需人工选择"}</td></tr>`;
          })
          .join("")
      : '<tr><td colspan="3" class="muted">源表未读取到责任人 / 项目成员名单</td></tr>'
  }</tbody></table></div></div>
<div class="detail-grid"><div class="panel"><div class="panel-title">数据校验提示</div><div class="panel-body">${
    issues.length
      ? `<ul class="detail-list">${issues.map(([n, d]) => `<li><div class="issue-name">${esc(n)}</div><div class="issue-note">${esc(d)}</div></li>`).join("")}</ul>`
      : '<div class="source-val">未发现明显冲突；仍需在第 3 步确认工作项类型与阶段。</div>'
  }</div></div><div class="panel"><div class="panel-title">数据对应边界</div><div class="panel-body"><div class="summary-row"><span>项目与工作项</span><strong>真实接口写入，单条创建</strong></div><div class="summary-row"><span>原生负责人</span><strong>单人，多人需分别匹配</strong></div><div class="summary-row"><span>阶段/里程碑</span><strong>plan 类工作项，可复用或新建</strong></div><div class="summary-row"><span>公式 / 工期 / 依赖</span><strong>不默认作为目标系统计算规则</strong></div></div></div></div>
<div class="message" id="message" role="status">${esc(state.message)}</div>`;
}

/* ───────────────────────── 第 3 步：类型映射 ───────────────────────── */
function overview() {
  const f = activeFile();
  if (!f) return { items: 0, typed: 0, parent: 0, phase: 0 };
  const rows = f.rows.filter((r) => r.kind === "work");
  return {
    items: rows.length,
    typed: rows.filter((r) => state.typeMaps[r.key]).length,
    parent: rows.filter((r) => state.parentMaps[r.key] || r.parentKey).length,
    phase: rows.filter((r) => state.phaseMaps[r.key] || r.phaseKey).length,
  };
}
/** 第 3 步标题行右侧：未勾选时显示引导；勾选后显示批量操作入口（类型 / 父工作项 / 阶段）。可被局部刷新。 */
function typeHeadRight() {
  const f = activeFile();
  const rows = f ? f.rows : [];
  const workRows = rows.filter((r) => r.kind === "work");
  const stageRows = rows.filter((r) => r.kind === "stage" || r.kind === "milestone");
  const types = allowedTypes();
  const selKeys = [...state.selectedKeys].filter((k) => workRows.some((r) => r.key === k));
  if (!selKeys.length) return '<span class="section-note">勾选左侧复选框可批量变更类型、父工作项与所属阶段 · 类型仅来自所选项目类型</span>';
  return `<div class="bulk-bar"><span class="bulk-count">已选中 ${selKeys.length} 项</span><select class="select" id="bulk-type" ${types.length ? "" : "disabled"}><option value="">${types.length ? "变更工作项类型…" : "请先选择项目类型"}</option>${types.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("")}</select><select class="select" id="bulk-parent"><option value="">变更父工作项…</option><option value="none">暂不设置父工作项</option>${workRows.map((x) => `<option value="${esc(x.key)}">${esc(x.title)}</option>`).join("")}</select><select class="select" id="bulk-phase"><option value="">变更阶段/里程碑…</option><option value="none">暂不关联阶段</option>${stageRows.map((x) => `<option value="${esc(x.key)}">${esc(x.title)}</option>`).join("")}</select><button class="btn" id="bulk-clear">取消选择</button></div>`;
}
function stepThree() {
  const f = activeFile();
  if (!f) return '<div class="empty">没有可映射的文件。</div>';
  const tpl = currentTemplate();
  const types = allowedTypes();
  const ov = overview();
  const rows = f.rows;
  const stageRows = rows.filter((r) => r.kind === "stage" || r.kind === "milestone");
  const workRows = rows.filter((r) => r.kind === "work");
  const canPhase = tpl && (tpl.type === "waterfall" || tpl.type === "hybrid") && state.types.some((t) => t.group === "plan");

  /* 批量选择：勾选后标题行右侧出现「已选中 N 项」与统一变更入口（参考 PingCode 工作项列表交互） */
  const bulkBar = typeHeadRight();
  const allChecked = workRows.length > 0 && workRows.every((r) => state.selectedKeys.has(r.key));

  const stageTable = stageRows
    .map((r) => {
      const key = r.key;
      const policy = state.phasePolicies[key] || (state.mode === "existing" && state.phases.length ? "reuse" : "new");
      const pick = state.phasePicks[key] || "";
      const opts = [["new", "新建阶段"], ["reuse", "复用已有阶段"], ["skip", "不导入该阶段"]];
      const phaseSelect = `<select class="select phase-pick" data-key="${esc(key)}" ${policy !== "reuse" ? "disabled" : ""}><option value="">请选择已有阶段</option>${state.phases
        .map((p) => `<option value="${esc(p.id)}" ${p.id === pick ? "selected" : ""}>${esc(p.title)}（${esc(p.typeName)}）</option>`)
        .join("")}</select>`;
      return `<tr><td>${esc(r.title)}<div class="source-val">${esc(r.sheetName)} · 第 ${r.rowNo} 行 · ${r.kind === "milestone" ? "里程碑计划候选" : "阶段计划候选"}</div></td><td>${r.kind === "milestone" ? "里程碑计划候选" : "阶段计划候选"}</td><td><select class="select phase-policy" data-key="${esc(key)}">${choices(opts, policy)}</select></td><td>${phaseSelect}</td></tr>`;
    })
    .join("");

  const workTable = rows
    .map((r) => {
      const key = r.key;
      const source = `${r.sheetName} · 第 ${r.rowNo} 行${r.level ? " · 大纲级别 " + r.level : ""}`;
      if (r.kind !== "work") return `<tr class="group-row"><td class="chk"></td><td><strong>${esc(r.title)}</strong><div class="source-val">${esc(source)} · ${r.kind === "milestone" ? "里程碑" : "阶段"}计划候选</div></td><td>—</td><td class="muted">—</td><td class="muted">计划候选，不作为工作项类型</td></tr>`;
      const pos = rows.indexOf(r);
      const possibleParents = workRows.filter((x) => rows.indexOf(x) < pos);
      const parentVal = state.parentMaps[key] !== undefined ? state.parentMaps[key] : r.parentKey || "";
      const phaseVal = state.phaseMaps[key] !== undefined ? state.phaseMaps[key] : r.phaseKey || "";
      const typeCell = tpl
        ? `<select class="select item-type" data-key="${esc(key)}">${choices([["", "请选择类型"], ...types.map((t) => [t.id, t.name])], state.typeMaps[key] || "")}</select>`
        : '<select class="select" disabled><option value="">请先选择项目类型</option></select>';
      return `<tr><td class="chk"><input type="checkbox" class="row-check" data-key="${esc(key)}" ${state.selectedKeys.has(key) ? "checked" : ""} aria-label="选择 ${esc(r.title)}"></td><td><strong>${esc(r.title)}</strong><div class="source-val">${esc(source)}</div><div class="source-val">${r.assigneeText ? "责任人：" + esc(r.assigneeText) + "；" : ""}${r.start || r.due ? "排期：" + esc(r.start || "-") + " ~ " + esc(r.due || "-") : "无排期"}</div></td><td>${typeCell}</td><td><select class="select parent-map" data-key="${esc(key)}">${choices(
          [["", "请选择父工作项"], ["none", "不设置父工作项"], ...possibleParents.map((x) => [x.key, x.title])],
          parentVal
        )}</select></td><td><select class="select phase-map" data-key="${esc(key)}">${choices(
          [["", "请选择所属阶段"], ["none", "暂不关联阶段"], ...stageRows.map((x) => [x.key, x.title])],
          phaseVal
        )}</select></td></tr>`;
    })
    .join("");

  const tplOptions = state.templates
    .map((t) => `<option value="${esc(t.id)}" ${t.id === state.templateId ? "selected" : ""}>${esc(t.name)}（${esc(typeLabel(t.type))} · ${t.isSystem ? "系统" : "自定义/扩展"}）</option>`)
    .join("");

  return `${banner("<strong>先选项目类型，再映射工作项类型：</strong>项目类型决定可选的工作项类型范围；「阶段 / Milestone」属计划类，不作为可选工作项类型。任务类工作项需再选择关联到阶段。", "warning")}
<div class="toolbar"><div class="toolbar-left"><span class="field-label">当前计划表</span><select class="select" id="file-select">${state.files
    .map((x, i) => `<option value="${i}" ${i === state.activeFile ? "selected" : ""}>${esc(x.fileName)}</option>`)
    .join("")}</select><span class="field-label">项目类型</span><select class="select" id="template-select"><option value="">请选择项目类型</option>${tplOptions}</select><span class="field-label">导入方式</span><select class="select" id="mode-select"><option value="new" ${state.mode === "new" ? "selected" : ""}>新建项目</option><option value="existing" ${state.mode === "existing" ? "selected" : ""}>导入到已有项目</option></select></div><span class="section-note">${esc(f.fileName)} · 全部 ${rows.length} 条记录</span></div>
${
  state.mode === "existing"
    ? `<div class="actionbox" style="margin:4px 0 10px;padding:9px 12px"><div class="toolbar-left"><span class="field-label">目标项目</span><select class="select" id="project-select" style="min-width:260px"><option value="">请选择已有项目</option>${state.projects
        .map((p) => `<option value="${esc(p.id)}" ${p.id === state.existingProjectId ? "selected" : ""}>${esc(p.name)}（${esc(p.identifier)} · ${esc(typeLabel(p.templateType))}）</option>`)
        .join("")}</select></div><div class="source-val" style="margin-top:6px">复用已有阶段仅在同一项目内有效；已读取 <strong>${state.phases.length}</strong> 个阶段/里程碑计划（group=plan 的工作项）。</div></div>`
    : '<div class="actionbox" style="margin:4px 0 10px;padding:9px 12px;line-height:1.7">新建项目时流程模板<strong>不会自动带出阶段</strong>（已实测）；源表中的阶段行将按「新建阶段」创建为 group=plan 的工作项，随后把任务关联进去。</div>'
}
<div class="actionbox" style="margin:4px 0 10px;padding:9px 12px;line-height:1.7">项目类型读取自<strong>当前 PingCode 账号</strong>：共 ${state.templates.length} 个流程模板（${state.templates.filter((t) => t.isSystem).length} 个系统 + ${state.templates.filter((t) => !t.isSystem).length} 个自定义/扩展，含 IPD 芯片流程）。${tpl ? `当前「${esc(tpl.name)}」下已有工作项类型 <strong>${state.types.length} 个</strong>，其中可选 <strong>${types.length} 个</strong>、计划类 ${state.types.length - types.length} 个。` : "选定后，下方「目标工作项类型」仅可在该类型已有工作项类型中选择。"}</div>
<div class="section-head"><h2 class="section-title">阶段计划候选</h2><span class="section-note">支持复用已有阶段 / 新建阶段；阶段与工作项类型分离</span></div>
<div class="panel"><div class="table-wrap"><table><colgroup><col style="width:34%"><col style="width:18%"><col style="width:20%"><col style="width:28%"></colgroup><thead><tr><th>源表阶段标题</th><th>识别结果</th><th>目标阶段处理</th><th>复用目标（选「复用」时）</th></tr></thead><tbody>${stageTable || '<tr><td colspan="4" class="muted">当前无阶段 / 里程碑候选</td></tr>'}</tbody></table></div></div>
<div class="section-head"><h2 class="section-title">工作项类型映射</h2><div class="type-head-right" id="type-head-right">${bulkBar}</div></div>
<div class="panel"><div class="table-wrap type-table"><table><colgroup><col style="width:40px"><col style="width:32%"><col style="width:20%"><col style="width:22%"><col style="width:22%"></colgroup><thead><tr><th class="chk"><input type="checkbox" id="check-all" ${allChecked ? "checked" : ""} aria-label="全选工作项"></th><th>源表工作项标题 / 线索</th><th>目标工作项类型</th><th>父工作项</th><th>所属阶段</th></tr></thead><tbody>${workTable}</tbody></table></div></div>
<div class="actionbox" id="mapping-summary">普通工作项：类型已选 <span id="typed-count">${ov.typed}</span> / ${ov.items}；父工作项已选 <span id="parent-count">${ov.parent}</span> / ${ov.items}；所属阶段已选 <span id="phase-count">${ov.phase}</span> / ${ov.items}。未选择类型的工作项不会写入。${canPhase ? "" : ' <span class="muted">当前项目类型不含计划类工作项，阶段关联将在导入时跳过。</span>'}</div>
<div class="message" id="message" role="status">${esc(state.message)}</div>`;
}

/* ───────────────────────── 第 4 步：执行 ───────────────────────── */
function matchedMemberId(file, text) {
  const first = String(text || "")
    .split(/[、,，;；/\s]+/)[0]
    .trim();
  if (!first) return "";
  return state.memberMaps[`${file.id}:${first}`] || guessMember(first);
}
function projectMemberIds(file) {
  return String(file.projectInfo.memberText || "")
    .split(/[、,，;；/\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => state.memberMaps[`${file.id}:${x}`] || guessMember(x))
    .filter(Boolean);
}
function buildPayload(file) {
  const tpl = currentTemplate();
  const info = file.projectInfo;
  const stageRows = file.rows.filter((r) => r.kind === "stage" || r.kind === "milestone");
  const workRows = file.rows.filter((r) => r.kind === "work");
  const stageT = stageType();
  const milestoneT = state.types.find((t) => t.group === "plan" && t.name === "Milestone") || stageT;
  const phases = stageRows
    .map((r) => {
      const policy = state.phasePolicies[r.key] || "new";
      if (policy === "skip") return null;
      const picked = state.phasePicks[r.key] || "";
      if (policy === "reuse" && picked) return { key: r.key, action: "reuse", phaseId: picked, title: r.title };
      return {
        key: r.key,
        action: "new",
        title: r.title,
        typeId: (r.kind === "milestone" ? milestoneT : stageT)?.id || "",
        start: r.start,
        due: r.due,
      };
    })
    .filter(Boolean);
  const items = workRows
    .filter((r) => state.typeMaps[r.key])
    .map((r) => {
      const p = state.parentMaps[r.key] !== undefined ? state.parentMaps[r.key] : r.parentKey || "";
      const ph = state.phaseMaps[r.key] !== undefined ? state.phaseMaps[r.key] : r.phaseKey || "";
      return {
        key: r.key,
        title: r.title,
        typeId: state.typeMaps[r.key],
        parentKey: p && p !== "none" ? p : "",
        phaseKey: ph && ph !== "none" ? ph : "",
        assigneeId: matchedMemberId(file, r.assigneeText),
        description: r.description,
        start: r.start,
        due: r.due,
      };
    });
  return {
    project: {
      name: info.name,
      identifier: info.identifier,
      description: info.description || "",
      templateId: tpl?.id || "",
      templateType: tpl?.type || "",
      templateName: tpl?.name || "",
      start: info.start,
      due: info.due,
      assigneeId: info.assigneeId || "",
      memberIds: projectMemberIds(file),
      existingProjectId: state.mode === "existing" ? state.existingProjectId : "",
    },
    phases,
    items,
  };
}
function stepFourHtml() {
  const tpl = currentTemplate();
  const total = state.files.reduce((n, f) => n + f.rows.filter((r) => r.kind === "work" && state.typeMaps[r.key]).length, 0);
  return `${banner(`<strong>本步骤将以当前登录账号（${esc(accountLabel())}）写入真实数据。</strong>点击「执行导入」后会创建项目、阶段计划与工作项，并回读结果。不会覆盖已有项目、不会创建企业成员。`, "danger")}
<div class="stats">${stat(state.files.length, "份计划表")}${stat(tpl ? tpl.name : "未选择", "项目类型")}${stat(total, "条工作项")}${stat(state.mode === "new" ? "新建项目" : "已有项目", "导入方式")}${stat(state.results.length, "已完成批次")}</div>
<div class="section-head"><h2 class="section-title">执行流程</h2><span class="section-note">按计划表逐个提交，实时显示进度</span></div>
<div class="panel">
  <div class="flow-row"><strong>1. 创建项目</strong><span>写入名称、标识、描述、起止、负责人与项目成员</span><span class="flow-state">真实接口</span></div>
  <div class="flow-row"><strong>2. 创建项目计划</strong><span>复用已有阶段或新建 group=plan 的阶段 / 里程碑工作项</span><span class="flow-state">真实接口</span></div>
  <div class="flow-row"><strong>3. 匹配人员</strong><span>使用当前账号真实成员 ID，不自动创建账号</span><span class="flow-state">真实数据</span></div>
  <div class="flow-row"><strong>4. 创建工作项</strong><span>仅使用所选项目类型下已有的工作项类型，写入父子关系</span><span class="flow-state">真实接口</span></div>
  <div class="flow-row"><strong>5. 关联阶段</strong><span>瀑布 / 混合项目通过 PATCH phase_id 关联</span><span class="flow-state">真实接口</span></div>
  <div class="flow-row"><strong>6. 展示项目结果</strong><span>回读项目、阶段与工作项，展示访问链接</span><span class="flow-state">真实回读</span></div>
</div>
<div class="progress" id="progress"><div id="progress-bar"></div></div>
<div class="actionbox" id="run-log">${state.results.length ? state.results.map((r) => `${r.ok ? "✓" : "!"} ${esc(r.fileName)}：${esc(r.summary)}`).join("<br>") : "尚未执行。"}</div>
<div class="actionbox"><label><input id="ack" type="checkbox" ${state.acknowledged ? "checked" : ""}>我已确认以上配置，同意以当前登录账号（${esc(accountLabel())}）创建真实项目数据。</label></div>
<div class="message" id="message" role="status">${esc(state.message)}</div>`;
}

/* ───────────────────────── 第 5 步：结果 ───────────────────────── */
function stepFive() {
  const okCount = state.results.filter((r) => r.ok).length;
  return `<div class="result"><div class="result-mark ${okCount ? "" : "bad"}">${okCount ? "✓" : "!"}</div><h2>${okCount ? "导入完成" : "导入未全部成功"}</h2><p>共 ${state.results.length} 个批次，成功 ${okCount} 个。以下为<strong>回读 PingCode 的真实结果</strong>，非设计示意。</p></div>
<div class="section-head"><h2 class="section-title">项目结果</h2><span class="section-note">以当前登录账号（${esc(accountLabel())}）写入并回读</span></div>
<div class="panel"><div class="table-wrap"><table><colgroup><col style="width:20%"><col style="width:14%"><col style="width:26%"><col style="width:20%"><col style="width:20%"></colgroup><thead><tr><th>来源计划表 / 项目</th><th>项目类型</th><th>项目信息</th><th>项目计划 / 工作项</th><th>结果</th></tr></thead><tbody>${
    state.results.length
      ? state.results
          .map((r) => {
            const d = r.data || {};
            const rb = d.readback || {};
            const p = d.project || {};
            return `<tr><td><strong>${esc(r.fileName)}</strong><div class="source-val">${esc(p.name || "-")}</div></td><td>${esc(p.templateName || "-")}<div class="source-val">${esc(typeLabel(p.templateType || ""))}</div></td><td>${esc(p.identifier || "-")}<div class="source-val">${p.id ? navLink("project", p.id, "打开项目") : "无链接"}</div></td><td>${rb.phaseCount ?? 0} 个阶段 / ${rb.workitemCount ?? 0} 条工作项<div class="source-val">已关联阶段 ${rb.withPhaseCount ?? 0} 条</div></td><td class="${r.ok ? "blue" : "muted"}">${r.ok ? "成功" : "部分失败"}<div class="source-val">${esc(r.summary)}</div></td></tr>`;
          })
          .join("")
      : '<tr><td colspan="5" class="muted">没有执行结果</td></tr>'
  }</tbody></table></div></div>
${
  state.results.some((r) => (r.data?.errors || []).length)
    ? `<div class="section-head"><h2 class="section-title">失败明细</h2></div><div class="panel"><div class="panel-body"><ul class="detail-list">${state.results
        .flatMap((r) => (r.data?.errors || []).map((e) => `<li><div class="issue-name">${esc(e.title)}</div><div class="issue-note">${esc(e.message)}</div></li>`))
        .join("")}</ul></div></div>`
    : ""
}
<div class="actionbox">阶段按 PingCode 原生逻辑处理：「阶段 / Milestone」是 group=plan 的工作项，不作为普通工作项类型；任务类工作项通过 PATCH phase_id 关联到阶段，且仅瀑布 / 混合项目有效。项目创建后流程模板不会自动带出阶段，因此新建项目时阶段由插件显式创建。</div>`;
}

/* ───────────────────────── 渲染与事件 ───────────────────────── */
/** keepScroll：仅微调（切换文件/工作表/模板等）时保留滚动位置；步骤切换默认回到顶部。 */
function render(opts = {}) {
  renderSteps();
  const pages = [stepOne, stepTwo, stepThree, stepFourHtml, stepFive];
  const box = $("content");
  const top = opts.keepScroll ? box.scrollTop : 0;
  box.innerHTML = pages[state.step]();
  box.scrollTop = top;
  renderFooter();
  bind();
}
function updateSummary() {
  const ov = overview();
  ["typed", "parent", "phase"].forEach((n, i) => {
    const el = document.getElementById(`${n}-count`);
    if (el) el.textContent = [ov.typed, ov.parent, ov.phase][i];
  });
}

/* ───────── 第 3 步局部刷新：勾选 / 批量操作只更新状态与工具栏，不重建表格、不滚动 ───────── */
function workRowsNow() {
  return (activeFile()?.rows || []).filter((r) => r.kind === "work");
}
function syncCheckAll() {
  const all = $("check-all");
  if (!all) return;
  const rows = workRowsNow();
  all.checked = rows.length > 0 && rows.every((r) => state.selectedKeys.has(r.key));
}
function flashMessage(text) {
  state.message = text;
  const el = $("message");
  if (el) el.textContent = text;
}
/** 校验不通过时就地提示并滚到提示处，不重建页面（避免提示落在视口外让用户误以为无响应） */
function notify(text) {
  state.message = text;
  const el = $("message");
  if (el) {
    el.textContent = text;
    try {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch {
      // 不支持平滑滚动的环境忽略
    }
    return;
  }
  render();
}
/** 把新值写回对应行的下拉框，不触碰其他 DOM */
function syncRowSelect(key, cls, value) {
  document.querySelectorAll(cls).forEach((s) => {
    if (s.dataset.key === key) s.value = value;
  });
}
function applyBulk(field, cls, value, label) {
  let n = 0;
  workRowsNow().forEach((r) => {
    if (!state.selectedKeys.has(r.key)) return;
    if (field === "parentMaps" && value === r.key) return; // 父工作项不能是自身
    state[field][r.key] = value;
    syncRowSelect(r.key, cls, value);
    n += 1;
  });
  flashMessage(`已将 ${n} 项工作项${label}`);
  updateSummary();
}
function bindBulkBar() {
  const bulkType = $("bulk-type");
  if (bulkType)
    bulkType.addEventListener("change", () => {
      if (!bulkType.value) return;
      const t = state.types.find((x) => x.id === bulkType.value);
      applyBulk("typeMaps", ".item-type", bulkType.value, `的类型统一变更为「${t?.name || bulkType.value}」`);
      bulkType.value = "";
    });
  const bulkParent = $("bulk-parent");
  if (bulkParent)
    bulkParent.addEventListener("change", () => {
      if (!bulkParent.value) return;
      const picked = bulkParent.value === "none" ? null : (activeFile()?.rows || []).find((r) => r.key === bulkParent.value);
      const label = bulkParent.value === "none" ? "暂不设置父工作项" : picked?.title || "所选父工作项";
      applyBulk("parentMaps", ".parent-map", bulkParent.value, `的父工作项统一变更为「${label}」`);
      bulkParent.value = "";
    });
  const bulkPhase = $("bulk-phase");
  if (bulkPhase)
    bulkPhase.addEventListener("change", () => {
      if (!bulkPhase.value) return;
      const picked = bulkPhase.value === "none" ? null : (activeFile()?.rows || []).find((r) => r.key === bulkPhase.value);
      const label = bulkPhase.value === "none" ? "暂不关联阶段" : picked?.title || "所选阶段";
      applyBulk("phaseMaps", ".phase-map", bulkPhase.value, `的所属阶段统一变更为「${label}」`);
      bulkPhase.value = "";
    });
  const bulkClear = $("bulk-clear");
  if (bulkClear)
    bulkClear.addEventListener("click", () => {
      state.selectedKeys.clear();
      document.querySelectorAll(".row-check").forEach((c) => (c.checked = false));
      flashMessage("");
      refreshTypeHead();
    });
}
function refreshTypeHead() {
  const box = $("type-head-right");
  if (!box) return;
  box.innerHTML = typeHeadRight();
  bindBulkBar();
  syncCheckAll();
}
function persistProjectInfo(f) {
  if (!f) return;
  const g = (id) => document.getElementById(id);
  if (g("p-name")) f.projectInfo.name = g("p-name").value.trim();
  if (g("p-identifier")) f.projectInfo.identifier = g("p-identifier").value.trim();
  if (g("p-start")) f.projectInfo.start = g("p-start").value.trim();
  if (g("p-due")) f.projectInfo.due = g("p-due").value.trim();
  if (g("p-assignee")) f.projectInfo.assigneeId = g("p-assignee").value;
  if (g("p-membertext")) f.projectInfo.memberText = g("p-membertext").value.trim();
}
async function loadTypes() {
  state.types = state.templateId ? await fetchWorkitemTypes(state.templateId) : [];
  const valid = new Set(state.types.filter((t) => t.group !== "plan").map((t) => t.id));
  Object.keys(state.typeMaps).forEach((k) => {
    if (!valid.has(state.typeMaps[k])) delete state.typeMaps[k];
  });
}
async function loadPhases() {
  state.phases = state.existingProjectId ? await fetchPhases(state.existingProjectId) : [];
}
async function runImports() {
  state.running = true;
  state.results = [];
  state.message = "";
  render();
  for (let i = 0; i < state.files.length; i++) {
    const f = state.files[i];
    try {
      const payload = buildPayload(f);
      if (!payload.items.length) throw new Error("没有已选择目标工作项类型的工作项，请返回第 3 步配置。");
      const data = await runImportBatch(payload, (done, total, label) => {
        const bar = $("progress-bar");
        if (bar) bar.style.width = `${Math.min(99, Math.round(((i + done / total) / state.files.length) * 100))}%`;
        const log = $("run-log");
        if (log) log.innerHTML = `<span class="blue">正在导入 ${esc(f.fileName)}：${esc(label)}（${done}/${total}）</span>`;
      });
      const rb = data.readback || {};
      state.results.push({
        fileName: f.fileName,
        ok: data.ok,
        data,
        summary: `${rb.workitemCount ?? (data.items || []).length} 条工作项 / ${rb.phaseCount ?? (data.phases || []).length} 个阶段${data.errors?.length ? "，" + data.errors.length + " 条失败" : ""}`,
      });
    } catch (e) {
      state.results.push({ fileName: f.fileName, ok: false, data: null, summary: e.message || String(e) });
    }
    const bar = $("progress-bar");
    if (bar) bar.style.width = `${Math.round(((i + 1) / state.files.length) * 100)}%`;
    const log = $("run-log");
    if (log) log.innerHTML = state.results.map((r) => `${r.ok ? "✓" : "!"} ${esc(r.fileName)}：${esc(r.summary)}`).join("<br>");
  }
  state.running = false;
  state.step = 4;
  render();
}

function bind() {
  const fi = $("file-input");
  if (fi)
    fi.addEventListener("change", async () => {
      const list = [...fi.files];
      state.message = "";
      for (const f of list) {
        try {
          state.files.push(await parseWorkbook(f, state.files.length));
        } catch (e) {
          state.message = `${f.name} 解析失败：${e.message || e}`;
        }
      }
      render();
    });
  document.querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", () => {
      state.files.splice(Number(b.dataset.remove), 1);
      state.activeFile = 0;
      render();
    })
  );
  document.querySelectorAll("#file-select").forEach((s) =>
    s.addEventListener("change", () => {
      if (state.step === 1) persistProjectInfo(activeFile());
      state.activeFile = Number(s.value);
      state.message = "";
      render({ keepScroll: true });
    })
  );
  const sheetSel = $("sheet-select");
  if (sheetSel)
    sheetSel.addEventListener("change", () => {
      const f = activeFile();
      f.activeSheet = Number(sheetSel.value);
      f.rows = applyColMap(f);
      render({ keepScroll: true });
    });
  document.querySelectorAll(".field-map").forEach((s) =>
    s.addEventListener("change", () => {
      const f = activeFile();
      const col = Number(s.dataset.col);
      const rule = FIELD_RULES.find((r) => r.label === s.value);
      Object.keys(f.colMap).forEach((k) => {
        if (f.colMap[k] === col) delete f.colMap[k];
      });
      if (rule) f.colMap[rule.target] = col;
      f.rows = applyColMap(f);
      render({ keepScroll: true });
    })
  );
  $("apply-map")?.addEventListener("click", () => {
    activeFile().rows = applyColMap(activeFile());
    state.message = "已按当前字段映射重新解析。";
    render({ keepScroll: true });
  });
  document.querySelectorAll(".member-map").forEach((s) =>
    s.addEventListener("change", () => {
      state.memberMaps[s.dataset.key] = s.value;
    })
  );
  const tplSel = $("template-select");
  if (tplSel)
    tplSel.addEventListener("change", async () => {
      state.templateId = tplSel.value;
      await loadTypes();
      state.message = "";
      render({ keepScroll: true });
    });
  const modeSel = $("mode-select");
  if (modeSel)
    modeSel.addEventListener("change", () => {
      state.mode = modeSel.value;
      if (state.mode === "new") state.existingProjectId = "";
      render({ keepScroll: true });
    });
  const projSel = $("project-select");
  if (projSel)
    projSel.addEventListener("change", async () => {
      state.existingProjectId = projSel.value;
      await loadPhases();
      const p = state.projects.find((x) => x.id === state.existingProjectId);
      if (p && p.templateId) {
        state.templateId = p.templateId;
        await loadTypes();
      }
      render({ keepScroll: true });
    });
  /* ── 批量选择（第 3 步）：全部局部更新，不重建表格、不滚动 ── */
  bindBulkBar();
  const checkAll = $("check-all");
  if (checkAll)
    checkAll.addEventListener("change", () => {
      if (checkAll.checked) workRowsNow().forEach((r) => state.selectedKeys.add(r.key));
      else state.selectedKeys.clear();
      document.querySelectorAll(".row-check").forEach((c) => (c.checked = checkAll.checked));
      refreshTypeHead();
    });
  document.querySelectorAll(".row-check").forEach((c) =>
    c.addEventListener("change", () => {
      if (c.checked) state.selectedKeys.add(c.dataset.key);
      else state.selectedKeys.delete(c.dataset.key);
      refreshTypeHead();
    })
  );
  /* ── 站内导航（项目 / 工作项链接交给平台 router） ── */
  document.querySelectorAll("[data-nav-kind]").forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      navigateTo(a.dataset.navKind, a.dataset.navId);
    })
  );
  document.querySelectorAll(".item-type").forEach((s) =>
    s.addEventListener("change", () => {
      state.typeMaps[s.dataset.key] = s.value;
      updateSummary();
    })
  );
  document.querySelectorAll(".parent-map").forEach((s) =>
    s.addEventListener("change", () => {
      state.parentMaps[s.dataset.key] = s.value;
      updateSummary();
    })
  );
  document.querySelectorAll(".phase-map").forEach((s) =>
    s.addEventListener("change", () => {
      state.phaseMaps[s.dataset.key] = s.value;
      updateSummary();
    })
  );
  document.querySelectorAll(".phase-policy").forEach((s) =>
    s.addEventListener("change", () => {
      state.phasePolicies[s.dataset.key] = s.value;
      // 局部更新同行的「复用目标」下拉可用状态，不重建表格
      document.querySelectorAll(".phase-pick").forEach((p) => {
        if (p.dataset.key === s.dataset.key) p.disabled = s.value !== "reuse";
      });
    })
  );
  document.querySelectorAll(".phase-pick").forEach((s) =>
    s.addEventListener("change", () => {
      state.phasePicks[s.dataset.key] = s.value;
    })
  );
  const ack = $("ack");
  if (ack) ack.addEventListener("change", () => (state.acknowledged = ack.checked));
  const next = $("next");
  if (next)
    next.addEventListener("click", () => {
      if (!state.files.length) {
        notify("请先上传至少一份项目计划表。");
        return;
      }
      if (state.step === 1) persistProjectInfo(activeFile());
      if (state.step === 2 && !state.templateId) {
        notify("请先选择项目类型，再进入下一步。");
        return;
      }
      state.step++;
      state.message = "";
      render();
    });
  $("back")?.addEventListener("click", () => {
    if (state.step === 1) persistProjectInfo(activeFile());
    state.step--;
    state.message = "";
    render();
  });
  $("run")?.addEventListener("click", async () => {
    if (!state.acknowledged) {
      notify("请先勾选「我已确认以上配置」，再执行导入。");
      return;
    }
    await runImports();
  });
  $("restart")?.addEventListener("click", () => {
    state.step = 0;
    state.files = [];
    state.results = [];
    state.acknowledged = false;
    state.typeMaps = {};
    state.parentMaps = {};
    state.phaseMaps = {};
    state.phasePolicies = {};
    state.phasePicks = {};
    state.memberMaps = {};
    state.selectedKeys.clear();
    state.message = "";
    render();
  });
}

async function boot() {
  $("content").innerHTML = '<div class="gate"><h2>正在读取当前账号…</h2></div>';
  renderHead();
  let access;
  try {
    access = await call("checkAccess");
  } catch (e) {
    $("content").innerHTML = `<div class="gate"><h2>无法连接插件后端</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  state.access = access;
  renderHead();

  // 当前登录用户（安装站点身份），仅用于头部展示
  try {
    const res = await api.invoke("/v2/myself");
    if (res.ok) {
      const me = await res.json();
      if (me?.display_name || me?.name) {
        state.access = { ...state.access, userName: me.display_name || me.name || state.access.userName };
        renderHead();
      }
    }
  } catch {
    // 身份展示失败不影响使用
  }

  if (!access.allowed) {
    $("steps").innerHTML = "";
    $("footer-left").innerHTML = "";
    $("footer-right").innerHTML = "";
    $("content").innerHTML = `<div class="gate"><h2>当前用户无权使用「项目批量导入」</h2><p>本应用仅对「项目批量导入设置」中登记的管理员开放。<br>请由 PingCode 后台管理员进入<strong>管理后台 → 应用设置 → 项目批量导入设置</strong>，点击「将当前用户设为管理员」（或按下方 ID 添加）后重新打开本页。</p><p class="source-val">当前用户 ID：${esc(access.userId || "未识别")} · 当前名单 ${access.adminCount} 人</p></div>`;
    return;
  }
  try {
    const [templates, members, projects] = await Promise.all([fetchTemplates(), fetchMembers(), fetchProjects()]);
    state.templates = templates;
    state.members = members;
    state.projects = projects;
  } catch (e) {
    $("content").innerHTML = `<div class="gate"><h2>读取当前账号数据失败</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  render();
}

boot();
