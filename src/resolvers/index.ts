import { Resolver } from "@pc-nexus/core";
import { kvs } from "@pc-nexus/storage";

/**
 * 数据链路（与原需求「所有数据均来自当前 PingCode 账号」对齐）：
 * - 项目类型 / 工作项类型 / 成员 / 项目 / 阶段 / 写入：前端经 @pc-nexus/bridge 的
 *   api.invoke 以「当前登录用户身份」直接调用安装站点的 PingCode REST API，
 *   无需企业令牌，也不需要任何凭证配置。
 * - 后端只负责管理员白名单（Nexus 托管 KVS），由「项目批量导入设置」页维护。
 */

const ADMIN_KEY = "pbi.admins.v1";

type Admin = {
  id: string;
  name: string;
  displayName: string;
  source: string;
  addedAt: number;
};

const resolver = new Resolver();

async function readAdmins(): Promise<Admin[]> {
  const v = await kvs.get<Admin[]>(ADMIN_KEY);
  return Array.isArray(v) ? v : [];
}

async function writeAdmins(list: Admin[]): Promise<void> {
  await kvs.set(ADMIN_KEY, list, { policy: "OVERRIDE" });
}

function currentUserId(context: any): string {
  return context?.user?.id || "";
}

/* ───────────────────────── 权限门禁 ───────────────────────── */

resolver.define("checkAccess", async (context) => {
  const admins = await readAdmins();
  const id = currentUserId(context);
  return {
    allowed: Boolean(id && admins.some((a) => a.id === id)),
    userId: id,
    adminCount: admins.length,
  };
});

/* ───────────────────────── 管理员白名单 ───────────────────────── */

resolver.define("listAdmins", async () => {
  const admins = await readAdmins();
  return { admins, count: admins.length };
});

resolver.define("addAdmin", async (_context, payload: any) => {
  const id = String(payload?.id || "");
  if (!id) throw new Error("缺少成员 ID。");
  const admins = await readAdmins();
  if (admins.some((a) => a.id === id)) return { admins, count: admins.length, added: false };
  admins.push({
    id,
    name: String(payload?.name || ""),
    displayName: String(payload?.displayName || payload?.name || ""),
    source: "current-site",
    addedAt: Date.now(),
  });
  await writeAdmins(admins);
  return { admins, count: admins.length, added: true };
});

resolver.define("removeAdmin", async (_context, payload: any) => {
  const id = String(payload?.id || "");
  const admins = (await readAdmins()).filter((a) => a.id !== id);
  await writeAdmins(admins);
  return { admins, count: admins.length };
});

/** 设置页「把当前登录用户设为管理员」：用于首次启用 */
resolver.define("addSelfAsAdmin", async (context, payload: any) => {
  const id = currentUserId(context);
  if (!id) throw new Error("无法识别当前用户。");
  const admins = await readAdmins();
  if (!admins.some((a) => a.id === id)) {
    admins.push({
      id,
      name: String(payload?.name || ""),
      displayName: String(payload?.displayName || payload?.name || id),
      source: "current-site",
      addedAt: Date.now(),
    });
    await writeAdmins(admins);
  }
  return { admins, count: admins.length };
});

export { resolver };
