/**
 * Local cache of the auth-core repository registry.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveDataDir } from "../util/data-dir.js";
export function repoRegistryCachePath(dataDir) {
    const override = process.env.DSH_MMW_TOOLS_REPOS_CACHE;
    if (override && override.length > 0)
        return override;
    return path.join(resolveDataDir({ dataDir }), "mmw-tools-repos.json");
}
function strings(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
export function readRepoRegistryCache(file = repoRegistryCachePath()) {
    if (!existsSync(file))
        return null;
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(parsed.repos))
            return null;
        const repos = [];
        for (const raw of parsed.repos) {
            const key = String(raw?.key ?? "").toLowerCase();
            const owner = String(raw?.owner ?? "").toLowerCase();
            const name = String(raw?.name ?? "").toLowerCase();
            if (!key || !owner || !name)
                continue;
            const command = (value) => {
                const record = value && typeof value === "object" ? value : {};
                const timeout = Number(record.timeoutSeconds ?? 300);
                return {
                    cmd: typeof record.cmd === "string" ? record.cmd : "",
                    timeoutSeconds: Number.isInteger(timeout) && timeout > 0 ? timeout : 300,
                };
            };
            const bootstrapRecord = raw.bootstrap && typeof raw.bootstrap === "object" ? raw.bootstrap : {};
            repos.push({
                key,
                owner,
                name,
                baseBranch: String(raw.baseBranch ?? "main"),
                branchPrefix: String(raw.branchPrefix ?? "content/"),
                allowlistPaths: strings(raw.allowlistPaths),
                denylistPaths: strings(raw.denylistPaths),
                ...(raw.preflight ? { preflight: command(raw.preflight) } : {}),
                ...(raw.bootstrap
                    ? {
                        bootstrap: {
                            ...command(raw.bootstrap),
                            whenMissing: String(bootstrapRecord.whenMissing ?? ""),
                        },
                    }
                    : {}),
                ...(typeof raw.prDefaultDraft === "boolean" ? { prDefaultDraft: raw.prDefaultDraft } : {}),
            });
        }
        if (repos.length === 0)
            return null;
        return {
            fetchedAt: Number(parsed.fetchedAt ?? 0),
            policyRevision: Number(parsed.policyRevision ?? 0),
            defaultRepo: typeof parsed.defaultRepo === "string" ? parsed.defaultRepo : null,
            repos,
        };
    }
    catch {
        return null;
    }
}
export function writeRepoRegistryCache(cache, file = repoRegistryCachePath()) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
    try {
        chmodSync(file, 0o600);
    }
    catch {
        // Windows may not enforce POSIX modes.
    }
}
