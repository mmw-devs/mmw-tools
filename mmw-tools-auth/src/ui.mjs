export const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MMW Tools 权限管理</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <header>
    <div>
      <small>MMW · 内部工具授权</small>
      <h1>MMW Tools 权限管理</h1>
    </div>
    <div id="account"></div>
  </header>
  <main>
    <div id="notice" role="status" aria-live="polite"></div>

    <section id="welcome" hidden>
      <h2>使用飞书身份登录</h2>
      <p>登录后可以管理成员角色和工具权限。仅限指定飞书组织的成员。</p>
      <a class="button" href="/auth/feishu/start">使用飞书登录</a>
    </section>

    <section id="denied" hidden>
      <h2>没有管理权限</h2>
      <p>当前账号可以登录，但还不是权限管理员。请联系管理员授予 <code>admin</code> 角色。</p>
    </section>

    <section id="workspace" hidden>
      <h2>成员与角色</h2>
      <p class="muted">角色只是权限包；“直授权限”用于临时例外。停用会立即撤销该成员的全部插件 token。</p>
      <div id="member-list"></div>

      <h2>仓库注册表</h2>
      <p class="muted">这里登记允许操作的仓库。插件启动时读取这张表；未登记的仓库会被拒绝。</p>
      <div id="repo-list"></div>
      <details>
        <summary>新增或更新仓库</summary>
        <div class="repo-form">
          <input id="repo-owner" type="text" placeholder="owner">
          <input id="repo-name" type="text" placeholder="repo">
          <input id="repo-base" type="text" placeholder="baseBranch，例如 main">
          <input id="repo-prefix" type="text" placeholder="branchPrefix，例如 content/">
          <input id="repo-allow" type="text" placeholder="allowlist，逗号分隔">
          <input id="repo-deny" type="text" placeholder="denylist，逗号分隔">
          <button id="repo-save" type="button">保存仓库</button>
        </div>
      </details>

      <details>
        <summary>最近操作</summary>
        <div id="audit"></div>
      </details>
    </section>
  </main>
  <footer>MMW Tools · 飞书鉴权核心 · 路由消费者：DSH agent</footer>
  <script src="/app.js"></script>
</body>
</html>`;

export const css = `:root{font-family:system-ui,"Microsoft YaHei",sans-serif;color:#23323d;background:#f3f5f7;font-size:15px}
*{box-sizing:border-box}body{margin:0}header,main,footer{max-width:1100px;margin:auto;padding:24px 32px}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:1px solid #d9e1e7}
h1{margin:6px 0;font-size:26px}h2{font-size:20px;margin-top:0}small,.muted{color:#647780}
section{background:white;border:1px solid #dde4e8;border-radius:12px;padding:22px;margin-bottom:18px}
a.button,button{display:inline-block;padding:9px 13px;margin:4px 8px 4px 0;border:0;border-radius:6px;
background:#17646b;color:white;cursor:pointer;text-decoration:none;font:inherit}
button.secondary{background:#e9eef1;color:#23323d}button:disabled{opacity:.55;cursor:wait}
.member{border-top:1px solid #e3e8ec;padding:14px 0;display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.member:first-child{border-top:0}.member strong{min-width:120px}
.member label{display:inline-flex;align-items:center;gap:4px;margin-right:8px}
.member input[type=text]{min-width:240px;padding:7px;border:1px solid #b7c6cf;border-radius:6px;font:inherit}
.member input[type=checkbox]{width:auto}
.member details.grants{flex-basis:100%;border-top:1px dashed #dde4e8;padding-top:8px}
.member details.grants summary{cursor:pointer;color:#17646b}
.grant-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:5px 0}
.grant-row .key{min-width:260px;font-weight:600;overflow-wrap:anywhere}
.repo-row{border-top:1px solid #e3e8ec;padding:14px 0;display:grid;grid-template-columns:1.2fr 1fr 1fr 2fr 2fr auto;gap:8px;align-items:center}
.repo-row:first-child{border-top:0}.repo-row input[type=text]{width:100%;padding:7px;border:1px solid #b7c6cf;border-radius:6px;font:inherit}
.repo-row .key{font-weight:600;overflow-wrap:anywhere}.repo-form{display:flex;flex-wrap:wrap;gap:8px;padding-top:8px}
.repo-form input{min-width:180px;padding:7px;border:1px solid #b7c6cf;border-radius:6px;font:inherit}
@media(max-width:900px){.repo-row{grid-template-columns:1fr 1fr}}
#notice:not(:empty){background:#fff3cf;border:1px solid #e2c878;padding:12px;border-radius:8px;margin-bottom:16px}
#audit p{margin:6px 0;color:#526671;font-size:14px}code{background:#f1f4f6;padding:1px 5px;border-radius:4px}
footer{color:#647780;font-size:13px}
@media(max-width:720px){header,main,footer{padding:16px}header{flex-direction:column}.member{align-items:flex-start}}
`;

export const js = String.raw`
const $ = (id) => document.getElementById(id);
const notice = (text) => { $("notice").textContent = text; };
let me;

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["content-type"] = "application/json";
  if (me?.csrf && options.method && options.method !== "GET") headers["x-csrf-token"] = me.csrf;
  const response = await fetch(url, { ...options, headers });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) {
    const error = new Error(data.message || "请求失败");
    error.status = response.status;
    throw error;
  }
  return data;
}

function show(id, visible) { $(id).hidden = !visible; }

async function boot() {
  notice("");
  try {
    me = await api("/api/me");
  } catch (error) {
    if (error.status === 401) {
      show("welcome", true); show("workspace", false); show("denied", false);
      return;
    }
    notice(error.message);
    return;
  }
  show("welcome", false); show("workspace", me.isAdmin); show("denied", !me.isAdmin);
  $("account").replaceChildren();
  const name = document.createElement("span");
  name.textContent = me.member.name + (me.isAdmin ? " · 管理员" : "");
  const logout = document.createElement("button");
  logout.textContent = "退出";
  logout.className = "secondary";
  logout.onclick = async () => {
    try { await api("/api/logout", { method: "POST", body: "{}" }); location.reload(); }
    catch (error) { notice(error.message); }
  };
  $("account").append(name, logout);
  if (me.isAdmin) {
    const roles = await api("/api/admin/roles");
    const repoData = await api("/api/admin/repos");
    await members(roles, repoData.repos);
    await repos();
    await audit();
  }
}

async function members(roles, repoList) {
  const rows = await api("/api/admin/members");
  const box = $("member-list");
  box.replaceChildren();
  for (const member of rows) {
    const row = document.createElement("div");
    row.className = "member";
    const name = document.createElement("strong");
    name.textContent = member.name;
    row.append(name);

    const inputs = {};
    for (const role of roles) {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = member.roles.includes(role.id);
      inputs[role.id] = checkbox;
      label.append(checkbox, document.createTextNode(role.title || role.id));
      row.append(label);
    }

    const enabledLabel = document.createElement("label");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = member.enabled;
    enabledLabel.append(enabled, document.createTextNode("启用"));
    row.append(enabledLabel);

    const grantBox = document.createElement("details");
    grantBox.className = "grants";
    const grantSummary = document.createElement("summary");
    grantSummary.textContent = "仓库授权";
    grantBox.append(grantSummary);
    const grantInputs = {};
    for (const repo of repoList) {
      const line = document.createElement("div");
      line.className = "grant-row";
      const repoName = document.createElement("span");
      repoName.className = "key";
      repoName.textContent = repo.key;
      line.append(repoName);
      grantInputs[repo.key] = [];
      for (const role of roles) {
        const label = document.createElement("label");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = (member.grants?.[repo.key] ?? []).includes(role.id);
        grantInputs[repo.key].push({ id: role.id, input: checkbox });
        label.append(checkbox, document.createTextNode(role.title || role.id));
        line.append(label);
      }
      grantBox.append(line);
    }
    row.append(grantBox);

    const save = document.createElement("button");
    save.textContent = "保存";
    save.onclick = async () => {
      save.disabled = true;
      try {
        const selectedRoles = Object.entries(inputs)
          .filter(([, input]) => input.checked)
          .map(([role]) => role);
        const grants = repoList.map((repo) => ({
          repo: repo.key,
          roles: (grantInputs[repo.key] ?? []).filter(({ input }) => input.checked).map(({ id }) => id),
        }));
        await api("/api/admin/members/" + member.id, {
          method: "PATCH",
          body: JSON.stringify({
            version: member.version,
            roles: selectedRoles,
            enabled: enabled.checked,
            grants,
          }),
        });
        notice("已保存：" + member.name);
        await members(roles, repoList);
        await audit();
      } catch (error) {
        notice(error.message);
      } finally {
        save.disabled = false;
      }
    };
    row.append(save);

    const effective = document.createElement("span");
    effective.className = "muted";
    const grantText = Object.entries(member.grants ?? {})
      .map(([repo, roles]) => repo + ": " + roles.join("/"))
      .join("；");
    effective.textContent =
      "全局角色：" + (member.roles.length ? member.roles.join(", ") : "(无)") +
      (member.isAdmin ? " · 管理员" : "") +
      (grantText ? " · 仓库：" + grantText : " · 无仓库授权");
    row.append(effective);
    box.append(row);
  }
  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "还没有成员登录过。";
    box.append(empty);
  }
}

async function repos() {
  const data = await api("/api/admin/repos");
  const box = $("repo-list");
  box.replaceChildren();
  for (const repo of data.repos) {
    const row = document.createElement("div");
    row.className = "repo-row";

    const key = document.createElement("span");
    key.className = "key";
    key.textContent = repo.key + (repo.isDefault ? " · 默认" : "");
    row.append(key);

    const base = document.createElement("input");
    base.type = "text";
    base.value = repo.baseBranch;
    base.title = "baseBranch";
    const prefix = document.createElement("input");
    prefix.type = "text";
    prefix.value = repo.branchPrefix;
    prefix.title = "branchPrefix";
    const allow = document.createElement("input");
    allow.type = "text";
    allow.value = repo.allowlistPaths.join(", ");
    allow.title = "allowlistPaths";
    const deny = document.createElement("input");
    deny.type = "text";
    deny.value = repo.denylistPaths.join(", ");
    deny.title = "denylistPaths";

    const enabledLabel = document.createElement("label");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = repo.enabled;
    enabledLabel.append(enabled, document.createTextNode("启用"));

    const save = document.createElement("button");
    save.textContent = "保存";
    save.onclick = async () => {
      save.disabled = true;
      try {
        await api("/api/admin/repos", {
          method: "PUT",
          body: JSON.stringify({
            owner: repo.owner,
            name: repo.name,
            baseBranch: base.value,
            branchPrefix: prefix.value,
            allowlistPaths: listOf(allow.value),
            denylistPaths: listOf(deny.value),
            enabled: enabled.checked,
          }),
        });
        notice("已保存仓库：" + repo.key);
        await repos();
        await audit();
      } catch (error) {
        notice(error.message);
      } finally {
        save.disabled = false;
      }
    };

    row.append(base, prefix, allow, deny, enabledLabel, save);
    box.append(row);
  }
  if (data.repos.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "还没有登记仓库。";
    box.append(empty);
  }
}

const listOf = (text) =>
  text.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);

async function audit() {
  const events = await api("/api/admin/audit");
  const box = $("audit");
  box.replaceChildren();
  for (const event of events) {
    const row = document.createElement("p");
    row.textContent = new Date(event.at).toLocaleString("zh-CN") + " · " + event.action + " · " + event.target;
    box.append(row);
  }
}

$("repo-save").onclick = async () => {
  const button = $("repo-save");
  button.disabled = true;
  try {
    await api("/api/admin/repos", {
      method: "PUT",
      body: JSON.stringify({
        owner: $("repo-owner").value,
        name: $("repo-name").value,
        baseBranch: $("repo-base").value || "main",
        branchPrefix: $("repo-prefix").value || "content/",
        allowlistPaths: listOf($("repo-allow").value),
        denylistPaths: listOf($("repo-deny").value),
        enabled: true,
      }),
    });
    for (const id of ["repo-owner", "repo-name", "repo-base", "repo-prefix", "repo-allow", "repo-deny"]) {
      $(id).value = "";
    }
    notice("仓库已保存");
    await repos();
    await audit();
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};

boot().catch((error) => notice(error.message));
`;

export const confirmHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MMW Tools 操作确认</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <header>
    <div>
      <small>MMW · 服务端强确认</small>
      <h1>确认高危操作</h1>
    </div>
    <div id="account"></div>
  </header>
  <main>
    <div id="notice" role="status" aria-live="polite"></div>
    <section id="card">
      <p class="muted">正在加载确认详情…</p>
    </section>
  </main>
  <footer>MMW Tools · 此确认仅能通过浏览器飞书会话完成，一次性有效</footer>
  <script src="/confirm.js"></script>
</body>
</html>`;

export const confirmJs = `
const $ = (id) => document.getElementById(id);
let csrf = "";

function notice(text) {
  $("notice").textContent = text || "";
}

function confirmationIdFromPath() {
  const match = /^\\/confirm\\/([A-Za-z0-9_-]{16,128})$/.exec(location.pathname);
  return match ? match[1] : "";
}

function row(label, value) {
  const p = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = label + "：";
  p.append(strong, document.createTextNode(String(value)));
  return p;
}

async function decide(id, decision, buttons) {
  for (const btn of buttons) btn.disabled = true;
  try {
    const res = await fetch("/api/confirmations/" + encodeURIComponent(id) + "/decision", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({ decision }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "提交失败");
    notice(data.status === "approved" ? "已批准。请回到 Agent 重试该操作。" : "已拒绝本次操作。");
    await load();
  } catch (err) {
    notice(err.message);
    for (const btn of buttons) btn.disabled = false;
  }
}

async function load() {
  const id = confirmationIdFromPath();
  const card = $("card");
  if (!id) {
    card.textContent = "确认链接无效。";
    return;
  }
  const res = await fetch("/api/confirmations/" + encodeURIComponent(id));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    card.textContent = data.message || "无法加载确认请求。";
    return;
  }
  csrf = data.csrf || "";
  $("account").textContent = data.member?.name || "";
  const c = data.confirmation;
  card.replaceChildren(
    row("仓库", c.repo),
    row("操作", c.operationId),
    ...(c.prNumber ? [row("PR", "#" + c.prNumber)] : []),
    row("状态", c.status),
    row("有效期至", new Date(c.expiresAt).toLocaleString())
  );
  if (c.summary && typeof c.summary === "object") {
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(c.summary, null, 2);
    pre.style.overflowX = "auto";
    pre.style.background = "#f3f5f7";
    pre.style.padding = "12px";
    pre.style.borderRadius = "6px";
    card.append(pre);
  }
  if (c.status === "pending" && !c.expired) {
    const approveBtn = document.createElement("button");
    approveBtn.type = "button";
    approveBtn.textContent = "批准并允许执行一次";
    const denyBtn = document.createElement("button");
    denyBtn.type = "button";
    denyBtn.className = "secondary";
    denyBtn.textContent = "拒绝";
    const buttons = [approveBtn, denyBtn];
    approveBtn.onclick = () => decide(id, "approve", buttons);
    denyBtn.onclick = () => decide(id, "deny", buttons);
    card.append(approveBtn, denyBtn);
  }
}

load().catch((err) => notice(err.message));
`;
