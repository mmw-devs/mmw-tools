/**
 * Option C AuthUiPort: guides operators to either run `mmw-tools login` or
 * open the local loopback authorization page.
 */
import type { AuthSignInHint, AuthUiPort } from "@mmw-devs/mmw-tools-core";

export class CliAndWebAuthUiPort implements AuthUiPort {
  private readonly getLoginUrl: () => string | undefined;
  private readonly cliCommand: string;

  constructor(opts: {
    getLoginUrl?: () => string | undefined;
    cliCommand?: string;
  } = {}) {
    this.getLoginUrl = opts.getLoginUrl ?? (() => undefined);
    this.cliCommand = opts.cliCommand ?? "mmw-tools login";
  }

  describeSignIn(): AuthSignInHint {
    const loginUrl = this.getLoginUrl();
    if (loginUrl) {
      return {
        mode: "cli-and-web",
        cliCommand: this.cliCommand,
        loginUrl,
        message: `请运行 \`${this.cliCommand}\`，或在浏览器打开本地授权页完成飞书登录：${loginUrl}`,
      };
    }
    return {
      mode: "cli",
      cliCommand: this.cliCommand,
      message: `请运行 \`${this.cliCommand}\` 完成飞书登录。`,
    };
  }
}
