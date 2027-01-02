import crypto from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface BridgeConfigFile {
  version: 2;
  port: number;
  token: string;
  workspaceId: string | null;
  instanceId: string;
  pid: number;
  startedAt: number;
  updatedAt: number;
}

export interface BackendProcessResultLike {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type BackendProcessRunner = (
  toolId: string,
  args?: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<BackendProcessResultLike>;

export interface ConfigPermissionOptions {
  runProcess?: BackendProcessRunner;
  signal?: AbortSignal;
}

export interface PermissionTightenResult {
  tightened: boolean;
  warning?: string;
}

const WINDOWS_ACL_TOTAL_BUDGET_MS = 6000;

export function getDefaultBridgeDir(): string {
  const override = process.env.TAU_BRIDGE_DIR;
  if (override && override.trim()) return override.trim();
  return path.join(os.homedir(), ".editor", "tau-mcp-bridge");
}

export function getWorkspacesDir(): string {
  return path.join(getDefaultBridgeDir(), "workspaces");
}

/**
 * 为每个资料库生成确定、无路径穿越风险的独立文件名。
 * 使用清洗后前缀 + SHA-256 短哈希，既具可读性又保证不同 workspaceId 绝不碰撞。
 */
export function workspaceConfigFilename(workspaceId: string | null): string {
  const raw = workspaceId && workspaceId.trim() ? workspaceId.trim() : "__default__";
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const safePrefix = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 32);
  return `${safePrefix || "ws"}-${hash}.json`;
}

export function resolveWorkspaceConfigPath(workspaceId: string | null): string {
  const explicit = process.env.TAU_BRIDGE_CONFIG;
  if (explicit && explicit.trim()) return explicit.trim();
  return path.join(getWorkspacesDir(), workspaceConfigFilename(workspaceId));
}

function resolveWindowsPrincipals(): string[] {
  const candidates: string[] = [];
  let osUser = "";
  try {
    osUser = os.userInfo().username || "";
  } catch {
    // fallback to env vars below
  }
  const domain = process.env.USERDOMAIN?.trim() || "";
  const envUser = process.env.USERNAME?.trim() || "";
  if (domain && osUser) candidates.push(`${domain}\\${osUser}`);
  if (domain && envUser && envUser !== osUser) candidates.push(`${domain}\\${envUser}`);
  if (osUser) candidates.push(osUser);
  if (envUser && envUser !== osUser) candidates.push(envUser);
  return [...new Set(candidates.filter(Boolean))];
}

async function restrictWindowsAcl(
  targetPath: string,
  options?: ConfigPermissionOptions,
): Promise<PermissionTightenResult> {
  if (!options?.runProcess) {
    const warning = `未注入官方后台 process 执行器，无法收紧 Windows 配置文件 ACL (${targetPath})`;
    console.warn(`[tau-mcp-bridge] ${warning}`);
    return { tightened: false, warning };
  }
  const candidates = resolveWindowsPrincipals();
  if (candidates.length === 0) {
    const warning = `无法识别当前 Windows 用户名，未能收紧配置文件 ACL (${targetPath})`;
    console.warn(`[tau-mcp-bridge] ${warning}`);
    return { tightened: false, warning };
  }

  const deadline = Date.now() + WINDOWS_ACL_TOTAL_BUDGET_MS;
  let lastError: string | null = null;

  for (const principal of candidates) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 500) {
      lastError = lastError ?? "超出启动期 Windows ACL 收紧总时限（6s）";
      break;
    }
    try {
      const res = await options.runProcess(
        "icacls",
        [targetPath, "/inheritance:r", "/grant:r", `${principal}:(R,W)`],
        { timeoutMs: Math.min(remainingMs, WINDOWS_ACL_TOTAL_BUDGET_MS), signal: options.signal },
      );
      if (res.exitCode === 0) {
        return { tightened: true };
      }
      const detail = (res.stderr || res.stdout || "").trim();
      lastError = `icacls exitCode=${res.exitCode}${detail ? `: ${detail}` : ""}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const warning = `Windows 配置文件 ACL 收紧失败 (${targetPath}): ${lastError ?? "未知错误"}；请检查本机用户权限或手动限制该文件仅当前用户可读。`;
  console.warn(`[tau-mcp-bridge] ${warning}`);
  return { tightened: false, warning };
}

export async function tightenConfigFilePermissions(
  filePath: string,
  options?: ConfigPermissionOptions,
): Promise<PermissionTightenResult> {
  try {
    await stat(filePath);
  } catch {
    return { tightened: true };
  }
  if (process.platform === "win32") {
    return await restrictWindowsAcl(filePath, options);
  }
  try {
    await chmod(filePath, 0o600);
    return { tightened: true };
  } catch (err) {
    const warning = `无法收紧文件权限 (${filePath}): ${err instanceof Error ? err.message : String(err)}`;
    console.warn(`[tau-mcp-bridge] ${warning}`);
    return { tightened: false, warning };
  }
}

/**
 * 原子写入桥接配置文件并强制收紧权限：
 * - Unix：目标目录若为新建则尝试 0o700；临时文件与目标文件均显式设为 0o600。
 * - Windows：通过官方后台 SDK（ctx.process.run("icacls", ...)）在统一 6s 预算内对临时文件移除继承并仅授予当前用户读写权限，
 *   随后同目录原子 rename（NTFS 同目录重命名保留显式非继承 ACL，同时避免启动期多次外部进程超时）。
 */
export async function writeBridgeConfigAtomic(
  configPath: string,
  data: BridgeConfigFile,
  options?: ConfigPermissionOptions,
): Promise<PermissionTightenResult> {
  const dir = path.dirname(configPath);
  let dirExisted = true;
  try {
    await stat(dir);
  } catch {
    dirExisted = false;
  }
  await mkdir(dir, { recursive: true, ...(process.platform !== "win32" ? { mode: 0o700 } : {}) });
  if (!dirExisted && process.platform !== "win32") {
    await chmod(dir, 0o700).catch(() => {});
  }

  const base = path.basename(configPath);
  const tmpPath = path.join(dir, `.${base}.${crypto.randomUUID()}.tmp`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;

  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    const permResult = await tightenConfigFilePermissions(tmpPath, options);
    await rename(tmpPath, configPath);
    if (process.platform !== "win32") {
      const postResult = await tightenConfigFilePermissions(configPath, options);
      return permResult.tightened ? postResult : permResult;
    }
    return permResult;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 后台退出时清理自身工作区注册文件（仅在 pid、instanceId 与 workspaceId 全部匹配时删除，避免误删新接管实例）。
 */
export async function removeBridgeConfigIfOwned(
  configPath: string,
  owner: { pid: number; instanceId: string; workspaceId: string | null },
): Promise<boolean> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BridgeConfigFile>;
    if (
      parsed.pid === owner.pid &&
      parsed.instanceId === owner.instanceId &&
      (parsed.workspaceId ?? null) === owner.workspaceId
    ) {
      await unlink(configPath);
      return true;
    }
  } catch {
    // Ignore missing or concurrently replaced config file
  }
  return false;
}
