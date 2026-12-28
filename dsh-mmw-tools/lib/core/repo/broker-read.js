/**
 * Broker read proxy client.
 */
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GithubRefusedError } from "./guard.js";
import { readWriteCredential } from "./broker-write.js";
export function brokerReadEnabled(cfg) {
    return Boolean(cfg.brokerUrl && readWriteCredential(cfg.writeAuthFile));
}
function authHeaders(cfg) {
    const credential = readWriteCredential(cfg.writeAuthFile);
    if (!cfg.brokerUrl || !credential) {
        throw new GithubRefusedError("broker-read-unavailable", "读操作需要 broker 代理凭据；请先完成飞书登录。");
    }
    return credential.kind === "feishu"
        ? { "x-mmw-feishu-token": credential.token }
        : { authorization: `Bearer ${credential.token}` };
}
function urlFor(cfg, pathname, query) {
    const url = new URL(pathname, cfg.brokerUrl);
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "")
            url.searchParams.set(key, value);
    }
    return url;
}
async function readError(response) {
    const text = await response.text().catch(() => "");
    let parsed = {};
    try {
        parsed = text ? JSON.parse(text) : {};
    }
    catch {
        /* use generic message */
    }
    const code = typeof parsed.error === "string" ? parsed.error : "broker-read-failed";
    const message = typeof parsed.message === "string"
        ? parsed.message
        : `broker 拒绝了读操作（HTTP ${response.status}）`;
    throw new GithubRefusedError(code, message);
}
export async function brokerRead(cfg, pathname, query = {}, timeoutMs = 60_000) {
    let response;
    try {
        response = await fetch(urlFor(cfg, pathname, query), {
            method: "GET",
            headers: authHeaders(cfg),
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
    catch (err) {
        throw new GithubRefusedError("broker-unreachable", `无法连接 broker ${cfg.brokerUrl}: ${err.message ?? String(err)}`);
    }
    if (!response.ok)
        await readError(response);
    return (await response.json());
}
export async function brokerReadBundle(cfg, pathname, query, destination, timeoutMs = 120_000) {
    let response;
    try {
        response = await fetch(urlFor(cfg, pathname, query), {
            method: "GET",
            headers: authHeaders(cfg),
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
    catch (err) {
        throw new GithubRefusedError("broker-unreachable", `无法连接 broker ${cfg.brokerUrl}: ${err.message ?? String(err)}`);
    }
    if (!response.ok || !response.body)
        await readError(response);
    const out = createWriteStream(destination, { mode: 0o600 });
    try {
        await pipeline(Readable.fromWeb(response.body), out);
    }
    catch (err) {
        throw new GithubRefusedError("broker-bundle-failed", `下载仓库快照失败：${err.message ?? String(err)}`);
    }
    return {
        sha: response.headers.get("x-commit-sha") ?? "",
        repository: response.headers.get("x-repository") ?? "",
    };
}
