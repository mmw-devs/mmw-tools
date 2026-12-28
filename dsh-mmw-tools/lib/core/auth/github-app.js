/**
 * GitHub App authentication — JWT minting and installation-token exchange.
 */
import { createSign } from "node:crypto";
const GITHUB_API = "https://api.github.com";
const JWT_BACKDATE_SECONDS = 60;
const JWT_TTL_SECONDS = 540;
export class GithubAppError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "GithubAppError";
        this.code = code;
    }
}
function b64url(input) {
    return Buffer.from(input)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}
export function mintAppJwt(opts) {
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT" };
    const payload = {
        iat: now - JWT_BACKDATE_SECONDS,
        exp: now + JWT_TTL_SECONDS,
        iss: String(opts.appId),
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    let signature;
    try {
        const signer = createSign("RSA-SHA256");
        signer.update(signingInput);
        signer.end();
        signature = signer.sign(opts.privateKeyPem);
    }
    catch (err) {
        throw new GithubAppError("jwt-invalid-key", `could not sign the App JWT; the private key is unreadable or not an RSA key (${err.code ?? "unknown error"})`);
    }
    return `${signingInput}.${b64url(signature)}`;
}
export async function createInstallationToken(opts) {
    const jwt = mintAppJwt({
        appId: opts.appId,
        privateKeyPem: opts.privateKeyPem,
        now: opts.now,
    });
    const doFetch = opts.fetchImpl ?? fetch;
    const url = `${GITHUB_API}/app/installations/${encodeURIComponent(String(opts.installationId))}/access_tokens`;
    const body = {};
    if (opts.repositories && opts.repositories.length > 0)
        body.repositories = opts.repositories;
    if (opts.permissions && Object.keys(opts.permissions).length > 0) {
        body.permissions = opts.permissions;
    }
    let res;
    try {
        res = await doFetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jwt}`,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "mmw-tools-broker",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });
    }
    catch (err) {
        throw new GithubAppError("token-exchange-failed", `could not reach GitHub to exchange the App JWT: ${err.message}`);
    }
    if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
            const payload = (await res.json());
            if (typeof payload.message === "string")
                message = payload.message;
        }
        catch {
            /* keep status-only */
        }
        throw new GithubAppError("token-exchange-failed", `GitHub refused the installation token (HTTP ${res.status}): ${message}`);
    }
    let payload;
    try {
        payload = (await res.json());
    }
    catch {
        throw new GithubAppError("token-response-malformed", "GitHub returned a non-JSON body for the installation token");
    }
    if (typeof payload.token !== "string" || payload.token.length === 0) {
        throw new GithubAppError("token-response-malformed", "GitHub returned no installation token");
    }
    if (typeof payload.expires_at !== "string") {
        throw new GithubAppError("token-response-malformed", "GitHub returned no expiry for the installation token");
    }
    const expiresAt = Date.parse(payload.expires_at);
    if (!Number.isFinite(expiresAt)) {
        throw new GithubAppError("token-response-malformed", "GitHub returned an unparseable installation token expiry");
    }
    const permissions = {};
    if (payload.permissions && typeof payload.permissions === "object") {
        for (const [k, v] of Object.entries(payload.permissions)) {
            if (typeof v === "string")
                permissions[k] = v;
        }
    }
    const repositories = Array.isArray(payload.repositories)
        ? payload.repositories
            .map((r) => (typeof r?.full_name === "string" ? r.full_name : ""))
            .filter((s) => s.length > 0)
        : [];
    return { token: payload.token, expiresAt, permissions, repositories };
}
export class InstallationTokenCache {
    marginMs;
    current = null;
    constructor(marginMs = 10 * 60 * 1000) {
        this.marginMs = marginMs;
    }
    get(now = Date.now()) {
        if (!this.current)
            return null;
        if (this.current.expiresAt - this.marginMs <= now)
            return null;
        return this.current;
    }
    set(token) {
        this.current = token;
    }
    clear() {
        this.current = null;
    }
}
