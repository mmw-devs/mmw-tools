/** Shared plugin storage; Codex supplies an isolated absolute directory. */
import { homedir } from "node:os";
import path from "node:path";
export function pluginDataDir() {
    const configured = process.env.MMW_TOOLS_DATA_DIR;
    if (configured === undefined || configured === "") {
        return path.join(homedir(), ".dsh");
    }
    if (!path.isAbsolute(configured)) {
        throw new Error("MMW_TOOLS_DATA_DIR must be an absolute directory");
    }
    return path.normalize(configured);
}
