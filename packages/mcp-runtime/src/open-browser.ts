/**
 * Safe best-effort browser launcher for login and confirmation pages.
 *
 * Only `https:` URLs and loopback `http://127.0.0.1` / `http://localhost` URLs
 * are accepted, and `execFile` is used so no shell interpolation occurs.
 */
import { execFile } from "node:child_process";

export interface OpenBrowserOptions {
  disabled?: boolean;
}

export function isAllowedBrowserUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function openBrowser(
  url: string,
  opts: OpenBrowserOptions = {}
): Promise<boolean> {
  if (opts.disabled === true || process.env.MMW_NO_BROWSER === "1") {
    return Promise.resolve(false);
  }
  if (!isAllowedBrowserUrl(url)) {
    return Promise.resolve(false);
  }

  let command: string;
  let args: string[];
  if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", url];
  } else {
    command = "xdg-open";
    args = [url];
  }

  return new Promise((resolve) => {
    try {
      const child = execFile(command, args, { windowsHide: true }, (err) => {
        resolve(!err);
      });
      child.unref();
    } catch {
      resolve(false);
    }
  });
}
