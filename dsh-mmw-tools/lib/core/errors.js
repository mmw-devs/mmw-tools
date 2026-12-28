export function formatRefusal(code, message) {
    return `[${code}] ${message}`;
}
export class MmwRefusedError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(formatRefusal(code, message));
        this.name = "MmwRefusedError";
        this.code = code;
        if (details !== undefined)
            this.details = details;
    }
}
