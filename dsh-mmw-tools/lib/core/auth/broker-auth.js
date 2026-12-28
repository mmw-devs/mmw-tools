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
const INSTALLATION_MARGIN_MS = 10 * 60 * 1000;
export class BrokerAuth {
    broker;
    now;
    tokenFile;
    writeAuthFile;
    repository;
    feishu;
    installation = null;
    constructor(opts) {
        this.broker = opts.broker ?? new BrokerClient({ brokerUrl: opts.brokerUrl });
        this.now = opts.now ?? (() => Date.now());
        this.tokenFile = opts.installationTokenFile;
        this.writeAuthFile = (opts.writeAuthFile ?? "").trim();
        this.repository = (opts.repository ?? "").trim();
        this.feishu = opts.feishu ?? null;
    }
    assertRepository(issued) {
        if (!this.repository || !issued.repository)
            return;
        if (issued.repository === this.repository)
            return;
        throw new BrokerError("repo-mismatch", `broker signed a token for ${issued.repository}, but this plugin is bound to ${this.repository}`);
    }
    async hydrate() { }
    async resolvedStatus() {
        return (await this.feishuCredential()) ? "authorized" : "no_token";
    }
    async phase() {
        return (await this.feishuCredential()) ? "signed_in" : "signed_out";
    }
    async repoAccess() {
        try {
            const token = await this.ensureInstallationToken(false);
            return token
                ? { state: "ready", reason: "" }
                : { state: "unavailable", reason: "尚未登录飞书" };
        }
        catch (err) {
            return {
                state: "unavailable",
                reason: err instanceof Error ? err.message : String(err),
            };
        }
    }
    async view() {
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
    feishuView(issued) {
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
    async ensureInstallationToken(force = false) {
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
        let issued;
        try {
            issued = await this.mintInstallationToken(feishuToken);
        }
        catch (err) {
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
    async repoPolicy() {
        const credential = await this.feishuCredential();
        if (!credential) {
            throw new BrokerError("session-required", "no Feishu credential; sign in first");
        }
        if (!this.repository) {
            throw new BrokerError("repo-mismatch", "this plugin has no repository binding");
        }
        return this.broker.getRepoPolicy(credential, this.repository);
    }
    async feishuCredential() {
        return this.feishu ? this.feishu.credential() : null;
    }
    async mintInstallationToken(feishuToken) {
        return this.broker.getInstallationTokenForFeishu(feishuToken, this.repository);
    }
    async ensureFresh() {
        const before = this.installation?.token ?? null;
        try {
            const token = await this.ensureInstallationToken(false);
            return token !== null && token !== before;
        }
        catch (err) {
            if (err instanceof BrokerError && err.code === "session-rejected") {
                this.installation = null;
                await this.removeTokenFile();
                await this.removeWriteAuth();
                return false;
            }
            throw err;
        }
    }
    async refresh() {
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
        }
        catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
    }
    async clearAll() {
        this.installation = null;
        await this.removeTokenFile();
        await this.removeWriteAuth();
    }
    async writeTokenFile(issued) {
        const payload = JSON.stringify({ accessToken: issued.token, expiresAt: issued.expiresAt, scope: "broker" }, null, 2);
        await writePrivateJson(this.tokenFile, payload);
    }
    async writeWriteAuth(_issued, feishuToken) {
        if (!this.writeAuthFile)
            return;
        if (!feishuToken) {
            await this.removeWriteAuth();
            return;
        }
        const payload = JSON.stringify({ kind: "feishu", token: feishuToken, expiresAt: 0 }, null, 2);
        await writePrivateJson(this.writeAuthFile, payload);
    }
    async removeWriteAuth() {
        if (!this.writeAuthFile || !existsSync(this.writeAuthFile))
            return;
        try {
            await unlink(this.writeAuthFile);
        }
        catch {
            /* best effort */
        }
    }
    async removeTokenFile() {
        if (!existsSync(this.tokenFile))
            return;
        try {
            await unlink(this.tokenFile);
        }
        catch {
            /* best effort */
        }
    }
}
export function installationTokenPath(dataDir) {
    const override = process.env.GHOST_TOKEN_FILE;
    if (override && override.length > 0)
        return override;
    return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-installation.json");
}
export function repoInstallationTokenPath(key, dataDir) {
    const slug = key.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return path.join(resolveDataDir({ dataDir }), `dsh-mmw-tools-installation-${slug}.json`);
}
export function writeAuthPath(dataDir) {
    const override = process.env.MMW_WRITE_AUTH_FILE;
    if (override && override.length > 0)
        return override;
    return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-write-auth.json");
}
