import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { chmod, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BridgeConfigFile {
  port: number;
  token: string;
  workspaceId: string | null;
  pid: number;
  updatedAt: number;
}

function resolveWindowsPrincipal(): string | null {
  try {
    const info = os.userInfo();
    if (process.env.USERDOMAIN && info.username) {
      return `${process.env.USERDOMAIN}\\${info.username}`;
    }
    if (info.username) return info.username;
  } catch {
    // fallback to env vars below
  }
  if (process.env.USERDOMAIN && process.env.USERNAME) {
    return `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  }
  return process.env.USERNAME || null;
}

async function restrictWindowsAcl(targetPath: string): Promise<void> {
  const candidates = [resolveWindowsPrincipal(), process.env.USERNAME].filter(
    (v, i, arr): v is string => typeof v === "string" && v.length > 0 && arr.indexOf(v) === i,
  );
  let lastError: unknown = null;
  for (const principal of candidates) {
    try {
      await execFileAsync(
        "icacls",
        [targetPath, "/inheritance:r", "/grant:r", `${principal}:(R,W)`],
        { windowsHide: true, timeout: 5000 },
      );
      return;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) {
    console.warn(`[tau-mcp-bridge] 无法收紧 Windows 文件 ACL (${targetPath}):`, lastError);
  }
}

export async function tightenConfigFilePermissions(filePath: string): Promise<void> {
  try {
    await stat(filePath);
  } catch {
    return;
  }
  if (process.platform === "win32") {
    await restrictWindowsAcl(filePath);
  } else {
    try {
      await chmod(filePath, 0o600);
    } catch (err) {
      console.warn(`[tau-mcp-bridge] 无法收紧文件权限 (${filePath}):`, err);
    }
  }
}

/**
 * 原子写入桥接配置文件并强制收紧权限：
 * - Unix：目标目录若为新建则尝试 0o700；临时文件与目标文件均显式设为 0o600。
 * - Windows：对临时文件执行 icacls 移除继承并仅授予当前用户读写权限，再原子 rename。
 */
export async function writeBridgeConfigAtomic(
  configPath: string,
  data: BridgeConfigFile,
): Promise<void> {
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
    await tightenConfigFilePermissions(tmpPath);
    await rename(tmpPath, configPath);
    // 某些文件系统 rename 后可能保留旧 inode/mode，再确保一次最终文件权限
    await tightenConfigFilePermissions(configPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}
