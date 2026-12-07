import * as XLSX from "xlsx";

/* 源表字段 → 目标字段的识别规则。仅按表头文字匹配，不做语义猜测。
 * keys 为强匹配（优先锁定）；weak 为弱匹配（仅在该字段尚未识别到时兜底）。
 * 「活动」在 MS Project 导出的计划表中是布尔标志列（值恒为「是/否」），
 * 不能作为任务标题列，因此降为 weak，避免挤掉真正的「名称」列。 */
export const FIELD_RULES = [
  { target: "title", label: "工作项标题", keys: ["任务项", "任务名称", "名称", "标题"], weak: ["活动名称", "活动", "工作内容"] },
  { target: "description", label: "工作项描述", keys: ["工作描述", "描述", "备注"] },
  { target: "start", label: "计划开始时间", keys: ["预计开始日期", "开始时间", "开始日期", "计划开始"] },
  { target: "due", label: "计划截止时间", keys: ["预计完成日期", "完成时间", "完成日期", "计划完成", "结束日期"] },
  { target: "assignee", label: "成员匹配", keys: ["责任人", "资源名称", "负责人"] },
  { target: "level", label: "父子层级", keys: ["大纲级别", "级别"] },
  { target: "category", label: "阶段/类别", keys: ["类别"] },
  { target: "duration", label: "预计工期", keys: ["计划天数", "工期"] },
  { target: "predecessor", label: "依赖关系", keys: ["前置任务"] },
  { target: "sourceId", label: "来源标识", keys: ["标识号", "序号"] },
];

export const TARGET_FIELDS = [
  "不导入",
  "工作项标题",
  "工作项描述",
  "计划开始时间",
  "计划截止时间",
  "父子层级",
  "阶段/类别",
  "成员匹配",
  "预计工期",
  "依赖关系",
  "来源标识",
];

function norm(v) {
  return String(v == null ? "" : v).replace(/\s+/g, "").trim();
}

function colLetter(i) {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Excel 值 → YYYY-MM-DD；无法识别返回空串 */
export function toDate(v) {
  if (v == null || v === "") return "";
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 20000 && v < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
  const s = String(v).trim();
  let m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  return "";
}

function detectHeader(rows) {
  let best = { idx: -1, score: 0, map: {} };
  const limit = Math.min(rows.length, 12);
  for (let r = 0; r < limit; r++) {
    const cells = rows[r] || [];
    const map = {};
    let score = 0;
    // 两轮扫描：先用强关键字锁定真实表头，再用弱关键字兜底，
    // 防止「活动」等布尔标志列抢占「名称」等标题列。
    for (const pass of [0, 1]) {
      cells.forEach((cell, c) => {
        const t = norm(cell);
        if (!t) return;
        for (const rule of FIELD_RULES) {
          if (map[rule.target] !== undefined) continue;
          const keys = pass === 0 ? rule.keys : rule.weak || [];
          if (keys.some((k) => t === k || t.includes(k))) {
            map[rule.target] = c;
            score += rule.target === "title" ? 3 : 1;
            break;
          }
        }
      });
    }
    if (map.title !== undefined && score > best.score) best = { idx: r, score, map };
  }
  return best;
}

function rightCell(rows, rowIdx, labelCol, fromCol) {
  const row = rows[rowIdx] || [];
  for (let c = fromCol; c < row.length; c++) {
    const v = norm(row[c]);
    if (v) return v;
  }
  return "";
}

/** 从表头之前的行提取项目基本信息（部分手工维护的计划表在表头前有项目信息区） */
function parseProjectInfo(rows, headerIdx, fileName) {
  const info = {
    name: fileName.replace(/\.(xlsx|xls|xlsm)$/i, ""),
    identifier: "",
    start: "",
    due: "",
    memberText: "",
    description: "",
  };
  const head = Math.min(headerIdx < 0 ? 6 : headerIdx, rows.length);
  for (let r = 0; r < head; r++) {
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const t = norm(row[c]);
      if (!t) continue;
      // 计划表常把「标签：值」写在同一单元格（如「项目简称：某某项目」），
      // 此时优先取冒号后的内容，避免误取右侧第一个非空单元格。
      const inlineVal = norm((String(row[c]).match(/[：:]\s*(.+)$/) || [])[1] || "");
      const next = rightCell(rows, r, c, c + 1);
      const value = inlineVal || next;
      if (t.includes("项目简称") || t.includes("项目名称")) info.name = value || info.name;
      else if (t.includes("项目编号")) info.identifier = value || next;
      else if (t.includes("启动日期") || t.includes("开始日期")) info.start = toDate(value) || toDate(row[c + 1]);
      else if (t.includes("结束日期") || t.includes("完成日期")) info.due = toDate(value) || toDate(row[c + 1]);
      else if (t.includes("项目成员名单") || t.includes("项目成员")) info.memberText = value || next;
    }
  }
  return info;
}

function cleanIdentifier(raw, index) {
  const s = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 15);
  return s || `PBI${String(index + 1).padStart(3, "0")}`;
}

function levelOf(v) {
  const n = parseInt(String(v).replace(/[^0-9]/g, ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 9) : 0;
}

/** WBS 编号深度：1 → 1，1.1 → 2，1.1.1 → 3；非数字编号返回 0（不参与层级推断）。 */
function wbsLevel(v) {
  const s = String(v ?? "").trim();
  if (!/^\d+(\.\d+)*$/.test(s)) return 0;
  return s.split(".").length;
}

function isStageTitle(title, category, level, hasLevelCol) {
  const t = String(title || "");
  if (/里程碑|⭐/.test(t)) return "milestone";
  if (/阶段/.test(t) && (!hasLevelCol || level <= 1)) return "stage";
  if (/阶段/.test(String(category || "")) && !hasLevelCol) return "stage";
  return "";
}

/** 依据当前 colMap 重新生成工作项行（第 2 步调整映射后调用） */
export function applyColMap(file) {
  const sheet = file.sheets[file.activeSheet] || file.sheets[0];
  if (!sheet) return [];
  const rows = sheet.rows;
  const headerIdx = file.headerIdx;
  const map = file.colMap;
  const hasLevelCol = map.level !== undefined;
  // 无「大纲级别」列时的兜底：若「序号 / 标识号」列存在 1.1 / 1.1.1 形式的 WBS 编号，
  // 则按编号深度推断父子层级（普通纯数字序号列不含小数点，不会触发）。
  const hasWbs =
    !hasLevelCol &&
    map.sourceId !== undefined &&
    rows.slice(headerIdx + 1).some((r) => /^\d+(\.\d+)+$/.test(String((r || [])[map.sourceId] ?? "").trim()));
  const out = [];
  const stack = [];
  let currentStageKey = "";

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const val = (f) => (map[f] === undefined ? "" : row[map[f]]);
    const category = norm(val("category"));
    // 部分计划表把阶段名写在「类别」列而「任务项」列留空，
    // 此时回退用类别作为标题，保证阶段行不丢失。
    let title = norm(val("title"));
    if (!title && category) title = category;
    if (!title) continue;
    const level = levelOf(val("level"));
    const fromCol = norm(val("assignee"));
    const mapped = file.assigneeIndex instanceof Map ? file.assigneeIndex.get(title) : null;
    const assigneeText = fromCol || (mapped && mapped.length ? mapped.join("、") : "");
    const start = toDate(val("start"));
    const due = toDate(val("due"));
    const kindFlag = isStageTitle(title, category, level, hasLevelCol);
    const kind = kindFlag || "work";
    const key = `${file.id}:${file.activeSheet}:${r}`;

    let parentKey = "";
    let phaseKey = "";
    if (hasLevelCol) {
      while (stack.length && stack[stack.length - 1].level >= (level || 1)) stack.pop();
      const parent = stack.length ? stack[stack.length - 1] : null;
      if (parent && parent.kind === "work") parentKey = parent.key;
      const stage = [...stack].reverse().find((x) => x.kind === "stage" || x.kind === "milestone");
      phaseKey = stage ? stage.key : "";
      stack.push({ key, level: level || 1, kind });
    } else {
      if (hasWbs) {
        const wl = wbsLevel(val("sourceId"));
        if (wl > 0) {
          while (stack.length && stack[stack.length - 1].level >= wl) stack.pop();
          const parent = stack[stack.length - 1];
          if (parent && parent.kind === "work") parentKey = parent.key;
          stack.push({ key, level: wl, kind });
        }
      }
      if (kind === "stage" || kind === "milestone") {
        currentStageKey = key;
        phaseKey = "";
      } else {
        phaseKey = currentStageKey;
      }
    }

    out.push({
      key,
      rowNo: r + 1,
      sheetName: sheet.name,
      title,
      description: norm(val("description")),
      start,
      due,
      assigneeText,
      category,
      level,
      duration: norm(val("duration")),
      predecessor: norm(val("predecessor")),
      sourceId: norm(val("sourceId")),
      kind,
      parentKey,
      phaseKey,
    });
  }
  return out;
}

/** 跨工作表建立「任务标题 → 责任人」索引。
 *  MS Project 导出的计划表把任务与资源拆在「任务_表」「工作分配_表」，
 *  主表没有责任人列，需按任务名称回填，否则导入后责任人全部为空。 */
function buildAssigneeIndex(sheets) {
  const idx = new Map();
  for (const sheet of sheets || []) {
    const rows = sheet.rows || [];
    for (let r = 0; r < Math.min(rows.length, 12); r++) {
      const cells = (rows[r] || []).map(norm);
      const ti = cells.findIndex((c) => ["任务名称", "任务项", "名称", "活动名称"].includes(c));
      const ri = cells.findIndex((c) => ["资源名称", "责任人", "负责人", "成员"].includes(c));
      if (ti < 0 || ri < 0 || ti === ri) continue;
      for (let k = r + 1; k < rows.length; k++) {
        const row = rows[k] || [];
        const t = norm(row[ti]);
        const who = norm(row[ri]);
        if (!t || !who) continue;
        const prev = idx.get(t) || [];
        if (!prev.includes(who)) prev.push(who);
        idx.set(t, prev);
      }
      break;
    }
  }
  return idx;
}

export async function parseWorkbook(fileObj, index) {
  const buf = await fileObj.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: false });
  const sheets = wb.SheetNames.map((name) => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", raw: false }),
  }));
  const id = `f${index}`;
  const first = sheets[0];
  const detected = detectHeader(first ? first.rows : []);
  const headerIdx = detected.idx;
  const colMap = { ...detected.map };
  const columns = [];
  const maxCols = Math.max(...(first ? first.rows.slice(0, Math.max(headerIdx + 1, 1)) : [[]]).map((r) => r.length), 0);
  for (let c = 0; c < maxCols; c++) {
    columns.push({
      index: c,
      letter: colLetter(c),
      header: headerIdx >= 0 ? norm((first.rows[headerIdx] || [])[c]) : "",
    });
  }
  const info = parseProjectInfo(first ? first.rows : [], headerIdx, fileObj.name);
  info.identifier = cleanIdentifier(info.identifier, index);
  const parsed = {
    id,
    fileName: fileObj.name,
    sheets,
    activeSheet: 0,
    headerIdx,
    colMap,
    columns,
    projectInfo: info,
    rows: [],
    assigneeIndex: buildAssigneeIndex(sheets),
  };
  parsed.rows = applyColMap(parsed);
  return parsed;
}
