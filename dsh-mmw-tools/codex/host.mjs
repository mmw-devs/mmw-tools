import path from "node:path";
import { randomUUID } from "node:crypto";
import Ajv from "ajv";

const PREFIX = "mcp__mmw-tools__";
const noop = () => {};
function refusal(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  return error;
}
function abortIfNeeded(signal) {
  if (signal?.aborted) throw refusal("mmw_call_cancelled", "工具调用已取消");
}
function jsonSnapshot(value) {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || encoded.length > 1_048_576) throw new Error("invalid JSON size");
    return JSON.parse(encoded);
  } catch {
    throw refusal("mmw_invalid_arguments", "参数必须是大小受限的 JSON 对象");
  }
}

/** The small host API exercised by mmw-tools; this does not run an agent. */
export function createCompatHost({ workspace, webServer, confirm, logger = {}, onToolsChanged = noop } = {}) {
  if (typeof workspace !== "string" || !path.isAbsolute(workspace)) {
    throw refusal("mmw_workspace_required", "必须明确指定绝对工作目录");
  }
  const root = path.resolve(workspace);
  const log = Object.fromEntries(["info", "warn", "error"].map((level) => [level,
    typeof logger[level] === "function" ? logger[level].bind(logger) : noop]));
  const ajv = new Ajv({ allErrors: true, strict: true, strictTypes: false,
    coerceTypes: false, useDefaults: false, removeAdditional: false });
  const tools = new Map();
  const listeners = new Map();
  const effects = new Map();
  const sections = new Map();
  const providers = new Set();
  const controllers = new Set();
  const sessionId = `codex_${randomUUID()}`;
  const session = Object.freeze({ id: sessionId });
  let disposed = false;
  let changeQueued = false;
  let queue = Promise.resolve();
  const ensureOpen = () => {
    if (disposed) throw refusal("mmw_tool_unavailable", "兼容宿主已经关闭");
  };
  const changed = () => {
    if (disposed || changeQueued) return;
    changeQueued = true;
    queueMicrotask(() => {
      changeQueued = false;
      if (!disposed) Promise.resolve().then(onToolsChanged).catch((error) => log.warn(String(error.message ?? error)));
    });
  };
  const services = {
    logger: log, webServer,
    workingDirectory: { get: (value) => value === session ? root : undefined },
    systemPrompt: { section(section) {
      ensureOpen();
      if (!section || typeof section.name !== "string" || typeof section.text !== "string") {
        throw refusal("mmw_unsupported_host_api", "无效的 systemPrompt section");
      }
      sections.set(section.name, { ...section });
      return () => sections.delete(section.name);
    } },
    skills: { registerProvider(provider) {
      ensureOpen(); providers.add(provider);
      return () => providers.delete(provider);
    } },
    tools: { register(definition) {
      ensureOpen();
      if (!definition || typeof definition.name !== "string" || typeof definition.execute !== "function") {
        throw refusal("mmw_unsupported_host_api", "需要真实 DSH ToolDefinition");
      }
      const name = definition.name.startsWith(PREFIX) ? definition.name.slice(PREFIX.length) : definition.name;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || tools.has(name)) {
        throw refusal("mmw_unsupported_host_api", `工具名称无效或重复：${name}`);
      }
      const inputSchema = jsonSnapshot(definition.__mmwMcpInputSchema ?? definition.parameters);
      if (inputSchema.type !== "object") throw refusal("mmw_unsupported_host_api", `工具 ${name} 需要对象参数 schema`);
      inputSchema.additionalProperties = false;
      const validateInput = ajv.compile(inputSchema);
      const validateOutput = definition.output?.schema ? ajv.compile(jsonSnapshot(definition.output.schema)) : null;
      const entry = { definition, name, inputSchema, validateInput, validateOutput };
      tools.set(name, entry); changed();
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (tools.get(name) === entry) tools.delete(name);
        changed();
      };
    } },
  };
  const ctx = {
    ...services,
    get(name) {
      ensureOpen();
      if (!Object.hasOwn(services, name) || services[name] === undefined) {
        throw refusal("mmw_unsupported_host_api", `未提供宿主服务：${name}`);
      }
      return services[name];
    },
    on(event, callback) {
      ensureOpen();
      if (event !== "tools/pre-execute" || typeof callback !== "function") {
        throw refusal("mmw_unsupported_host_api", `不支持的宿主事件：${event}`);
      }
      const list = listeners.get(event) ?? [];
      const record = { callback };
      list.push(record); listeners.set(event, list);
      return () => {
        const index = list.indexOf(record);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(body, label = Symbol("effect")) {
      ensureOpen();
      if (effects.has(label)) return effects.get(label);
      let active = true;
      const cleanup = body();
      if (cleanup !== undefined && typeof cleanup !== "function") {
        throw refusal("mmw_unsupported_host_api", "effect 必须同步返回清理函数");
      }
      const dispose = () => {
        if (!active) return;
        active = false; effects.delete(label);
        return cleanup?.();
      };
      effects.set(label, dispose);
      return dispose;
    },
  };

  async function executeCall(name, rawArgs, externalSignal) {
    ensureOpen(); abortIfNeeded(externalSignal);
    const entry = tools.get(name);
    if (!entry) throw refusal("mmw_tool_unavailable", `未知工具：${String(name)}`);
    const args = jsonSnapshot(rawArgs ?? {});
    if (!entry.validateInput(args)) {
      throw refusal("mmw_invalid_arguments", ajv.errorsText(entry.validateInput.errors, { dataVar: "arguments" }));
    }
    const controller = new AbortController();
    controllers.add(controller);
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
    const exec = Object.freeze({ name: entry.definition.name, signal,
      agent: Object.freeze({ id: sessionId, session, ctx }) });
    const hooks = [...(listeners.get("tools/pre-execute") ?? [])];
    let approvalUsed = false;
    const terminal = async () => {
      ensureOpen(); abortIfNeeded(signal);
      const value = await entry.definition.execute(args, exec);
      abortIfNeeded(signal);
      if (entry.validateOutput && !entry.validateOutput(value)) {
        throw refusal("mmw_invalid_output", "工具返回值不符合声明的 schema");
      }
      const render = entry.definition.output?.render;
      const content = render ? await render(args, value) : [{ type: "text", text: JSON.stringify(value) }];
      if (!Array.isArray(content) || content.some((block) => !block || typeof block.type !== "string")) {
        throw refusal("mmw_invalid_output", "工具 presenter 未返回内容块");
      }
      return { content };
    };
    const run = async (index, approved) => {
      ensureOpen(); abortIfNeeded(signal);
      if (index >= hooks.length) return terminal();
      let nextCalled = false;
      const result = await hooks[index].callback(exec, async () => {
        if (nextCalled) throw refusal("mmw_unsupported_host_api", "宿主 hook 重复调用 next");
        nextCalled = true;
        return run(index + 1, approved);
      });
      if (result?.kind === "deny") {
        const reason = String(result.reason ?? "工具调用被拒绝");
        const original = /^\[(mmw_[a-z0-9_]+)\]\s*/.exec(reason);
        if (original) {
          const error = new Error(reason);
          error.code = original[1];
          throw error;
        }
        throw refusal("mmw_route_denied", reason);
      }
      if (result?.kind === "ask") {
        if (nextCalled) throw refusal("mmw_unsupported_host_api", "hook 执行后才请求确认");
        if (approved) return run(index + 1, true);
        if (approvalUsed || typeof confirm !== "function") {
          throw refusal("mmw_confirmation_required", "当前客户端没有可用的人工确认能力");
        }
        approvalUsed = true;
        const accepted = await confirm({ name, args: jsonSnapshot(args), reason: String(result.reason ?? "请确认此操作"), signal });
        abortIfNeeded(signal);
        if (accepted !== true) throw refusal("mmw_confirmation_denied", "用户未确认该操作");
        // Recheck workspace and policy after the human delay. Approval covers
        // this one validated call and never replaces authorization.
        return run(0, true);
      }
      if (!nextCalled) throw refusal("mmw_unsupported_host_api", "hook 未提供受支持的执行决定");
      return result;
    };
    try { return await run(0, false); }
    finally { controllers.delete(controller); }
  }

  return {
    ctx,
    listTools() {
      ensureOpen();
      return [...tools.values()].map(({ definition, name, inputSchema }) => ({
        name, description: String(definition.description ?? ""), inputSchema: jsonSnapshot(inputSchema),
      }));
    },
    getInstructions() {
      return [...sections.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((section) => section.text).join("\n\n");
    },
    callTool(name, args, { signal } = {}) {
      // Serialize calls: the original plugin has a one-repository session.
      const result = queue.then(() => executeCall(name, args, signal));
      queue = result.catch(noop);
      return result;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of controllers) controller.abort();
      const cleanups = [...effects.values()].reverse();
      effects.clear();
      for (const cleanup of cleanups) {
        try { await cleanup(); } catch (error) { log.warn(String(error.message ?? error)); }
      }
      tools.clear(); listeners.clear(); providers.clear(); sections.clear();
    },
  };
}
