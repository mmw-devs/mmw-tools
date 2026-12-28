/**
 * Atomic private JSON persistence and broker session store.
 */
import { readFile, writeFile, mkdir, chmod, rename, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { resolveDataDir } from "../util/data-dir.js";

export async function writePrivateJson(file: string, payload: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    await writeFile(tmp, payload, { mode: 0o600 });
    try {
      await chmod(tmp, 0o600);
    } catch {
      // Windows / FAT may not enforce POSIX modes.
    }
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export function sessionPath(dataDir?: string): string {
  const override = process.env.DSH_GITHUB_ENGINEER_SESSION;
  if (override && override.length > 0) return override;
  return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-session.json");
}

export interface SessionRecord {
  sessionToken: string;
  login: string;
  expiresAt: number;
  brokerUrl: string;
  updatedAt: number;
}

export interface SessionStoreOptions {
  file?: string;
  dataDir?: string;
}

export class SessionStore {
  private readonly file: string;

  constructor(opts: SessionStoreOptions = {}) {
    this.file = opts.file ?? sessionPath(opts.dataDir);
  }

  get path(): string {
    return this.file;
  }

  async read(): Promise<SessionRecord | null> {
    if (!existsSync(this.file)) return null;
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionRecord>;
      if (
        typeof parsed.sessionToken !== "string" ||
        parsed.sessionToken.length === 0 ||
        typeof parsed.expiresAt !== "number"
      ) {
        return null;
      }
      return {
        sessionToken: parsed.sessionToken,
        login: typeof parsed.login === "string" ? parsed.login : "",
        expiresAt: parsed.expiresAt,
        brokerUrl: typeof parsed.brokerUrl === "string" ? parsed.brokerUrl : "",
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  async readValid(now = Date.now()): Promise<SessionRecord | null> {
    const record = await this.read();
    if (!record) return null;
    return record.expiresAt > now ? record : null;
  }

  async save(record: SessionRecord): Promise<void> {
    await writePrivateJson(this.file, JSON.stringify(record, null, 2));
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async describe(now = Date.now()): Promise<{
    signedIn: boolean;
    login: string;
    brokerUrl: string;
    expiresAt: number;
    secondsRemaining: number;
    sessionTokenMasked: string;
  }> {
    const record = await this.read();
    if (!record) {
      return {
        signedIn: false,
        login: "",
        brokerUrl: "",
        expiresAt: 0,
        secondsRemaining: 0,
        sessionTokenMasked: "",
      };
    }
    const remaining = Math.max(0, Math.floor((record.expiresAt - now) / 1000));
    return {
      signedIn: record.expiresAt > now,
      login: record.login,
      brokerUrl: record.brokerUrl,
      expiresAt: record.expiresAt,
      secondsRemaining: remaining,
      sessionTokenMasked: maskToken(record.sessionToken),
    };
  }
}

export function maskToken(token: string): string {
  if (typeof token !== "string" || token.length === 0) return "";
  if (token.length <= 12) return "*".repeat(token.length);
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}
