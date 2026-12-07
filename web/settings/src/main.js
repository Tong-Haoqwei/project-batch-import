import { invoke, api } from "@pc-nexus/bridge";
import "./styles.css";

const state = {
  me: null,
  members: [],
  memberSource: "",
  admins: [],
  message: "",
  busy: false,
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

function banner(text, kind = "") {
  return `<div class="banner ${kind}"><span class="banner-dot"></span><span>${text}</span></div>`;
}
function stat(value, label) {
  return `<div class="stat"><div class="stat-value">${esc(value)}</div><div class="stat-label">${esc(label)}</div></div>`;
}
function fmtTime(ts) {
  if (!ts) return "-";
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return "-";
  }
}

/* 成员列表：以当前登录用户身份读取安装站点成员（与 context.user.id 同源），分页取全 */
async function loadMembers() {
  const out = [];
  let page = 0;
  for (;;) {
    const res = await api.invoke(`/v2/directory/users?page_index=${page}&page_size=100`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    const list = (d.values || []).map((u) => ({
      id: u.id,
      name: u.name || "",
      displayName: u.display_name || u.name || "",
      email: u.email || "",
    }));
    out.push(...list);
    if (list.length < 100 || out.length >= 1000) break;
    page += 1;
    if (page > 20) break;
  }
  if (!out.length) throw new Error("成员列表为空");
  state.members = out;
  state.memberSource = "当前站点成员（以登录账号读取）";
}

function renderHead() {
  $("head-right").innerHTML = [
    `<span>${state.me ? esc(state.me.displayName || state.me.name || state.me.id.slice(0, 8)) : "当前用户"}</span>`,
  ].join("");
}

function render() {
  const admins = state.admins;
  const inList = state.me && admins.some((a) => a.id === state.me.id);
  $("content").innerHTML = `${banner(
    "<strong>权限说明：</strong>仅名单内的用户可使用左侧导航「项目批量导入」。本设置页位于应用详情导航，由 PingCode 后台管理员访问；新增 / 移除管理员会立即生效。"
  )}
<div class="stats">${stat(admins.length, "名管理员")}${stat(state.members.length, "名可选成员")}${stat(inList ? "已授权" : "未授权", "当前用户")}</div>
<div class="section-head"><h2 class="section-title">当前用户</h2><span class="section-note">首次启用可先把当前后台管理员加入名单</span></div>
<div class="panel"><div class="panel-body" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
  <div style="flex:1;min-width:220px"><div class="filename">${esc(state.me?.displayName || state.me?.name || "未读取到当前用户")}</div><div class="fileinfo">ID：${esc(state.me?.id || "-")} · ${inList ? '<span class="blue">已在管理员名单中</span>' : '<span class="muted">尚未加入名单</span>'}</div></div>
  <button class="btn" id="add-self" ${!state.me || inList || state.busy ? "disabled" : ""}>将当前用户设为管理员</button>
</div></div>
<div class="section-head"><h2 class="section-title">新增管理员</h2><span class="section-note">成员来源：${esc(state.memberSource)}</span></div>
<div class="panel"><div class="panel-body" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
  <select class="select" id="member-select" style="min-width:280px;flex:1"><option value="">请选择成员</option>${state.members
    .map((m) => `<option value="${esc(m.id)}" data-name="${esc(m.name)}" data-display="${esc(m.displayName)}">${esc(m.displayName || m.name)}${m.email ? "（" + esc(m.email) + "）" : ""}</option>`)
    .join("")}</select>
  <button class="btn primary" id="add-admin" ${state.busy ? "disabled" : ""}>新增管理员</button>
</div></div>
<div class="section-head"><h2 class="section-title">管理员名单</h2><span class="section-note">名单保存在插件托管存储中，跨会话生效</span></div>
<div class="panel"><div class="table-wrap"><table><colgroup><col style="width:26%"><col style="width:20%"><col style="width:20%"><col style="width:20%"><col style="width:14%"></colgroup><thead><tr><th>显示名</th><th>账号</th><th>来源</th><th>添加时间</th><th>操作</th></tr></thead><tbody>${
    admins.length
      ? admins
          .map(
            (a) => `<tr><td><strong>${esc(a.displayName || a.name || a.id.slice(0, 8))}</strong><div class="source-val">${esc(a.id)}</div></td><td>${esc(a.name || "-")}</td><td>${esc(a.source || "-")}</td><td>${esc(fmtTime(a.addedAt))}</td><td><button class="text-btn" data-remove="${esc(a.id)}" ${state.busy ? "disabled" : ""}>移除</button></td></tr>`
          )
          .join("")
      : '<tr><td colspan="5" class="muted">名单为空。请先把当前用户设为管理员，否则主应用将拒绝所有访问。</td></tr>'
  }</tbody></table></div></div>
<div class="actionbox"><strong>入口对应关系：</strong>本页为「项目批量导入设置」（应用详情导航）；主应用入口为左侧导航「项目批量导入」。插件的项目类型、工作项类型、成员、项目与工作项数据均以当前登录账号直接读写当前站点，不使用演示数据，也无需任何凭证配置。</div>
<div class="message" id="message" role="status">${esc(state.message)}</div>`;
  bind();
}

function bind() {
  $("add-self")?.addEventListener("click", async () => {
    state.busy = true;
    state.message = "";
    try {
      const r = await call("addSelfAsAdmin", {
        name: state.me?.name || "",
        displayName: state.me?.displayName || state.me?.name || "",
      });
      state.admins = r.admins;
      state.message = "已将当前用户加入管理员名单。";
    } catch (e) {
      state.message = e.message;
    }
    state.busy = false;
    render();
  });
  $("add-admin")?.addEventListener("click", async () => {
    const sel = $("member-select");
    const id = sel?.value || "";
    if (!id) {
      state.message = "请先选择成员。";
      render();
      return;
    }
    const opt = sel.options[sel.selectedIndex];
    state.busy = true;
    state.message = "";
    try {
      const r = await call("addAdmin", {
        id,
        name: opt?.dataset?.name || "",
        displayName: opt?.dataset?.display || "",
        source: "current-site",
      });
      state.admins = r.admins;
      state.message = r.added ? "已新增管理员。" : "该成员已在名单中。";
    } catch (e) {
      state.message = e.message;
    }
    state.busy = false;
    render();
  });
  document.querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", async () => {
      state.busy = true;
      state.message = "";
      try {
        const r = await call("removeAdmin", { id: b.dataset.remove });
        state.admins = r.admins;
        state.message = "已移除管理员。";
      } catch (e) {
        state.message = e.message;
      }
      state.busy = false;
      render();
    })
  );
}

async function boot() {
  $("content").innerHTML = '<div class="gate"><h2>正在读取设置…</h2></div>';
  try {
    const admins = await call("listAdmins");
    state.admins = admins.admins || [];
    renderHead();
  } catch (e) {
    $("content").innerHTML = `<div class="gate"><h2>无法连接插件后端</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  try {
    const res = await api.invoke("/v2/myself");
    if (res.ok) {
      const me = await res.json();
      state.me = { id: me.id, name: me.name || "", displayName: me.display_name || me.name || "" };
    }
  } catch {
    // 身份读取失败时仍可通过成员列表新增管理员
  }
  try {
    await loadMembers();
  } catch (e) {
    state.message = `成员列表读取失败：${e.message}`;
  }
  renderHead();
  render();
}

boot();
