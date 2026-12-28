/**
 * BrokerAuth — Feishu credential management for broker-minted read tokens
 * and broker-proxied write credentials.
 */
import { unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { resolveDataDir } from "../util/data-dir.js";
import { BrokerClient, BrokerError } from "./broker-client.js";
import { maskToken, writePrivateJson } from "./session-store.js";
import type { InstallationTokenResult, RepoPolicy } from "./broker-client.js";

export type AuthStatus = "no_token" | "authorized";

export interface AuthView {
  configured: boolean;
  mode: "feishu" | "none";
  login: string;
  scope: string;
  accessTokenMasked: string;
  accessTokenExpiresAt: number;
  tokenUpdatedAt: string;
}

export interface FeishuCredentialSource {
  credential(): Promise<string | null>;
}

export interface BrokerAuthOptions {
  brokerUrl: string;
  installationTokenFile: string;
  writeAuthFile?: string;
  repository?: string;
  feishu?: FeishuCredentialSource;
  broker?: BrokerClient;
  now?: () => number;
}

const INSTALLATION_MARGIN_MS = 10 * 60 * 1000;

export interface OpResult {
  ok: boolean;
  message: string;
}

export class BrokerAuth {
  private readonly broker: BrokerClient;
  private readonly now: () => number;
  private readonly tokenFile: string;
  private readonly writeAuthFile: string;
  private readonly repository: string;
  private readonly feishu: FeishuCredentialSource | null;
  private installation: InstallationTokenResult | null = null;

  constructor(opts: BrokerAuthOptions) {
    this.broker = opts.broker ?? new BrokerClient({ brokerUrl: opts.brokerUrl });
    this.now = opts.now ?? (() => Date.now());
    this.tokenFile = opts.installationTokenFile;
    this.writeAuthFile = (opts.writeAuthFile ?? "").trim();
    this.repository = (opts.repository ?? "").trim();
    this.feishu = opts.feishu ?? null;
  }

  private assertRepository(issued: InstallationTokenResult): void {
    if (!this.repository || !issued.repository) return;
    if (issued.repository === this.repository) return;
    throw new BrokerError(
      "repo-mismatch",
      `broker signed a token for ${issued.repository}, but this plugin is bound to ${this.repository}`
    );
  }

  async hydrate(): Promise<void> {}

  async resolvedStatus(): Promise<AuthStatus> {
    return (await this.feishuCredential()) ? "authorized" : "no_token";
  }

  async phase(): Promise<"signed_out" | "signed_in"> {
    return (await this.feishuCredential()) ? "signed_in" : "signed_out";
  }

  async repoAccess(): Promise<{ state: "ready" | "unavailable"; reason: string }> {
    try {
      const token = await this.ensureInstallationToken(false);
      return token
        ? { state: "ready", reason: "" }
        : { state: "unavailable", reason: "尚未登录飞书" };
    } catch (err) {
      return {
        state: "unavailable",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async view(): Promise<AuthView> {
    if (this.installation?.authMode === "feishu") {
      return this.feishuView(this.installation);
    }
    if (await this.feishuCredential()) {
      return this.feishuView(null);
    }
    return {
      configured: false,
      mode: "none",
      login: "",
      scope: "",
      accessTokenMasked: "",
      accessTokenExpiresAt: 0,
      tokenUpdatedAt: "",
    };
  }

  private feishuView(issued: InstallationTokenResult | null): AuthView {
    return {
      configured: true,
      mode: "feishu",
      login: issued?.login ?? "",
      scope: "broker",
      accessTokenMasked: issued ? maskToken(issued.token) : "",
      accessTokenExpiresAt: issued?.expiresAt ?? 0,
      tokenUpdatedAt: issued ? new Date(this.now()).toISOString() : "",
    };
  }

  async ensureInstallationToken(force = false): Promise<string | null> {
    const cached = this.installation;
    if (!force && cached && cached.expiresAt - INSTALLATION_MARGIN_MS > this.now()) {
      if (this.writeAuthFile) {
        const feishuToken = await this.feishuCredential();
        await this.writeWriteAuth(cached, feishuToken);
      }
      return cached.token;
    }

    const feishuToken = await this.feishuCredential();
    if (!feishuToken) {
      this.installation = null;
      await this.removeTokenFile();
      await this.removeWriteAuth();
      return null;
    }

    let issued: InstallationTokenResult;
    try {
      issued = await this.mintInstallationToken(feishuToken);
    } catch (err) {
      if (err instanceof BrokerError && err.code === "session-rejected") {
        this.installation = null;
        await this.removeTokenFile();
        await this.removeWriteAuth();
        return null;
      }
      throw err;
    }
    this.assertRepository(issued);
    this.installation = issued;
    await this.writeTokenFile(issued);
    await this.writeWriteAuth(issued, feishuToken);
    return issued.token;
  }

  async repoPolicy(): Promise<RepoPolicy> {
    const credential = await this.feishuCredential();
    if (!credential) {
      throw new BrokerError("session-required", "no Feishu credential; sign in first");
    }
    if (!this.repository) {
      throw new BrokerError("repo-mismatch", "this plugin has no repository binding");
    }
    return this.broker.getRepoPolicy(credential, this.repository);
  }

  private async feishuCredential(): Promise<string | null> {
    return this.feishu ? this.feishu.credential() : null;
  }

  private async mintInstallationToken(feishuToken: string): Promise<InstallationTokenResult> {
    return this.broker.getInstallationTokenForFeishu(feishuToken, this.repository);
  }

  async ensureFresh(): Promise<boolean> {
    const before = this.installation?.token ?? null;
    try {
      const token = await this.ensureInstallationToken(false);
      return token !== null && token !== before;
    } catch (err) {
      if (err instanceof BrokerError && err.code === "session-rejected") {
        this.installation = null;
        await this.removeTokenFile();
        await this.removeWriteAuth();
        return false;
      }
      throw err;
    }
  }

  async refresh(): Promise<OpResult> {
    try {
      const token = await this.ensureInstallationToken(true);
      if (!token) {
        return { ok: false, message: "尚未登录，请先完成飞书登录。" };
      }
      const expiresAt = this.installation?.expiresAt ?? 0;
      return {
        ok: true,
        message: `已获取仓库令牌，有效期至 ${new Date(expiresAt).toISOString()}。`,
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async clearAll(): Promise<void> {
    this.installation = null;
    await this.removeTokenFile();
    await this.removeWriteAuth();
  }

  private async writeTokenFile(issued: InstallationTokenResult): Promise<void> {
    const payload = JSON.stringify(
      { accessToken: issued.token, expiresAt: issued.expiresAt, scope: "broker" },
      null,
      2
    );
    await writePrivateJson(this.tokenFile, payload);
  }

  private async writeWriteAuth(
    _issued: InstallationTokenResult,
    feishuToken: string | null
  ): Promise<void> {
    if (!this.writeAuthFile) return;
    if (!feishuToken) {
      await this.removeWriteAuth();
      return;
    }
    const payload = JSON.stringify(
      { kind: "feishu", token: feishuToken, expiresAt: 0 },
      null,
      2
    );
    await writePrivateJson(this.writeAuthFile, payload);
  }

  private async removeWriteAuth(): Promise<void> {
    if (!this.writeAuthFile || !existsSync(this.writeAuthFile)) return;
    try {
      await unlink(this.writeAuthFile);
    } catch {
      /* best effort */
    }
  }

  private async removeTokenFile(): Promise<void> {
    if (!existsSync(this.tokenFile)) return;
    try {
      await unlink(this.tokenFile);
    } catch {
      /* best effort */
    }
  }
}

export function installationTokenPath(dataDir?: string): string {
  const override = process.env.GHOST_TOKEN_FILE;
  if (override && override.length > 0) return override;
  return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-installation.json");
}

export function repoInstallationTokenPath(key: string, dataDir?: string): string {
  const slug = key.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return path.join(resolveDataDir({ dataDir }), `dsh-mmw-tools-installation-${slug}.json`);
}

export function writeAuthPath(dataDir?: string): string {
  const override = process.env.MMW_WRITE_AUTH_FILE;
  if (override && override.length > 0) return override;
  return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-write-auth.json");
}
