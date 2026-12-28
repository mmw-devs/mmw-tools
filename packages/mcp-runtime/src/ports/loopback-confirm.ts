/**
 * Hybrid loopback-browser ConfirmationPort (ADR-0002).
 *
 * 1. If a matching approved one-time ticket already exists (operator approved
 *    via browser and retried), consume it atomically and approve.
 * 2. Otherwise create/reuse a pending ticket, optionally open the browser,
 *    and wait up to `syncWaitMs`.
 * 3. On timeout or `syncWaitMs <= 0`, return `status: "required"` with the
 *    confirmation URL and ticketId so short-timeout MCP clients stay healthy.
 */
import type {
  ConfirmationPort,
  ConfirmationRequest,
  ConfirmationResult,
} from "@mmw-devs/mmw-tools-core";

import {
  confirmationFingerprint,
  type LoopbackWebService,
} from "../loopback-web.js";
import { openBrowser } from "../open-browser.js";

export interface LoopbackWebConfirmPortOptions {
  web: LoopbackWebService;
  syncWaitMs?: number;
  autoOpenBrowser?: boolean;
  opener?: (url: string) => Promise<boolean>;
}

const DEFAULT_SYNC_WAIT_MS = 45_000;

export class LoopbackWebConfirmPort implements ConfirmationPort {
  private readonly web: LoopbackWebService;
  private readonly syncWaitMs: number;
  private readonly autoOpenBrowser: boolean;
  private readonly opener: (url: string) => Promise<boolean>;

  constructor(opts: LoopbackWebConfirmPortOptions) {
    this.web = opts.web;
    this.syncWaitMs = opts.syncWaitMs ?? DEFAULT_SYNC_WAIT_MS;
    this.autoOpenBrowser = opts.autoOpenBrowser !== false;
    this.opener = opts.opener ?? ((url) => openBrowser(url));
  }

  async confirm(
    request: ConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ConfirmationResult> {
    const fingerprint = confirmationFingerprint(request);

    // 1. Retry path: operator already clicked approve on the browser page.
    const approved = this.web.consumeApprovedTicket(fingerprint);
    if (approved) {
      return { status: "approved", note: "browser-ticket" };
    }

    // 2. Create or reuse pending ticket.
    const { ticket, url, reused } = this.web.createOrReusePendingTicket(
      fingerprint,
      request
    );

    if (!reused && this.autoOpenBrowser) {
      await this.opener(url).catch(() => false);
    }

    // 3. Optional short synchronous wait.
    if (this.syncWaitMs <= 0) {
      return {
        status: "required",
        reason: "请在浏览器确认页完成确认后，再重新发起该操作。",
        url,
        ticketId: ticket.ticketId,
      };
    }

    const decision = await this.web.waitForTicketDecision(
      ticket.ticketId,
      this.syncWaitMs,
      signal
    );
    if (decision === "approved") {
      if (this.web.consumeTicketById(ticket.ticketId)) {
        return { status: "approved", note: "browser-sync" };
      }
      return {
        status: "required",
        reason: "确认票据已失效或已被使用，请重新确认后再试。",
        url,
        ticketId: ticket.ticketId,
      };
    }
    if (decision === "denied") {
      return { status: "denied", reason: "操作者在浏览器确认页拒绝了本次操作" };
    }
    if (decision === "aborted") {
      return { status: "denied", reason: "确认等待已取消" };
    }
    return {
      status: "required",
      reason: "等待浏览器人工确认超时。请打开确认链接完成确认后，再重新发起该操作。",
      url,
      ticketId: ticket.ticketId,
    };
  }
}
