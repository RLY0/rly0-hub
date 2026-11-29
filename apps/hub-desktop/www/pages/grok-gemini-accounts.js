"use strict";
// 账号 page, xAI · Grok and Google · Gemini tabs (same layout as the Codex and Claude tabs,
// pages/account-cards.js). Both are 测试版: not yet tried with real accounts.
// - Grok: saved Grok CLI accounts (copies of its auth.json kept by rly0-core): quota, manual
//   switch and the opt-in auto-switch, rename, remove; add by `grok login` in a throw-away
//   folder, an auth.json file, or the official xAI API key.
// - Gemini: Antigravity keeps one login in the system keyring, shared with the Antigravity App and
//   IDE extensions, so the Hub cannot save or switch accounts there. It shows the current login's
//   quota from Antigravity's own /usage, read only when asked.
window.registerHubGrokGeminiAccounts = (
  { h, call, toast, failed, explain, go, LOGIN_ICONS, accountCards: cards },
  { pickFile, loginFailed },
) => {
  const GROK_ERRORS = {
    GROK_NOT_LOGGED_IN: "Grok 还没登录：先在 Grok 里登录（或用“+ 添加 → 网页登录”）",
    GROK_IDENTITY_UNKNOWN: "Grok 的登录文件里没有账号 ID，暂时无法保存",
    GROK_FILE_NOT_JSON: "这个文件不是 JSON。请选 Grok 的 auth.json 登录文件（在 ~/.grok 里）",
    GROK_FILE_NO_LOGIN:
      "文件里没有 Grok 登录。需要的是 Grok 的 auth.json（含 https://auth.x.ai 登录），或带 xAI Key 的账号 JSON",
    GROK_FILE_API_KEY: "这是 xAI API Key，不是账号登录：请用「+ 添加 → 官方 API Key」保存",
    GROK_FILE_IDENTITY_UNKNOWN: "文件里的登录没有账号 ID（user_id），无法区分是哪个账号",
    GROK_FILE_TOO_LARGE: "文件太大，不像是 Grok 登录文件",
  };
  const grokFailed = (error) => {
    const code = error && error.message;
    if (GROK_ERRORS[code]) toast(GROK_ERRORS[code]);
    else loginFailed(error);
  };
  const BETA_GROK = "测试中：切换会替换 Grok 的登录文件";
  const BETA_GEMINI = "测试中";

  /* ---------- xAI · Grok ---------- */
  function grok(root, alive) {
    const list = h("div", { class: "grid compact" });
    let failures = new Map();
    let accountCount = 0;
    const key = cards.keyCard("xai", { alive, saveFailed: loginFailed });
    const refresh = cards.refresher({
      alive,
      run: async () => {
        failures = cards.usageFailures(await call("agents.grokAccounts.usageAll"));
        await load();
        return failures.size;
      },
    });
    const syncRefresh = () =>
      refresh.setReason(
        accountCount
          ? null
          : "还没有保存的 Grok 账号，没有额度可刷新（xAI API Key 官方不提供额度查询）",
      );
    const saveCurrent = () =>
      call("agents.grokAccounts.importCurrent", {}).then(() => {
        toast("已保存当前 Grok 登录，之后可以一键切换");
        load().then(() => refresh.refresh());
      }, grokFailed);
    const importFile = () =>
      pickFile((content) =>
        call("agents.grokAccounts.importFile", { content }).then((result) => {
          if (result.key) {
            toast("文件里是 xAI API Key，已保存为官方 Key");
            key.reload().catch(() => undefined);
            return;
          }
          toast(
            result.alreadyCurrent
              ? "这就是当前登录的 Grok 账号，已保存"
              : result.expired
                ? `已导入 ${result.email || "Grok 账号"}；它的登录已过期，切换过去后 Grok 会自动续期`
                : `已导入 ${result.email || "Grok 账号"}，当前登录不受影响`,
          );
          load().then(() => refresh.refresh());
        }, grokFailed),
      );
    root.append(
      cards.pageHead({
        intro: "保存多个账号，一键切换",
        beta: BETA_GROK,
        refresh: refresh.element,
        saveCurrent: { onClick: saveCurrent },
        addItems: [
          {
            icon: LOGIN_ICONS.web,
            title: "网页登录",
            desc: "用浏览器登录另一个账号",
            onSelect: () =>
              window.openGrokAddLogin({
                h,
                call,
                toast,
                explain,
                onAdded: () => {
                  if (alive()) load().then(() => refresh.refresh());
                },
              }),
          },
          {
            icon: LOGIN_ICONS.file,
            title: "从文件导入",
            desc: "Grok 的 auth.json 登录文件（~/.grok/auth.json），或带 xAI Key 的账号 JSON",
            onSelect: importFile,
          },
          {
            icon: LOGIN_ICONS.key,
            title: "官方 API Key",
            desc: "xAI 控制台的 Key（xai-…）",
            onSelect: () => key.openForm(),
          },
        ],
      }),
      h(
        "div",
        { class: "grid compact account-auto" },
        cards.autoSwitchCard({
          alive,
          agent: "grok",
          vendor: "xAI",
          sub: "额度低时换到余量最多的 Grok 账号",
          windows: [["remainWeekly", "每周 / 每月额度", "额度阈值"]],
          beta: "测试中",
        }),
      ),
      list,
    );

    // Grok runs on its own login unless the AI 助手 page bound it to the xAI key or a relay.
    let using = "login";
    async function load() {
      const [listed, inUse] = await Promise.all([
        call("agents.grokAccounts.list").catch(() => null),
        cards.credentialInUse("grok", "xai"),
      ]);
      if (!alive()) return;
      using = inUse;
      key.setInUse(using === "key");
      const accounts = (listed && listed.accounts) || [];
      accountCount = accounts.length;
      syncRefresh();
      const live =
        listed && listed.liveLoggedIn && (listed.liveUnsaved || listed.liveIdentityUnknown);
      const unsaved = live
        ? cards.accountCard({
            name: (listed.live && listed.live.email) || "当前 Grok 登录",
            facts: ["还没保存"],
            current: using === "login",
            signedIn: using !== "login",
            quota: cards.quotaCards(null, { kinds: ["额度"], reason: "保存后会读取它的额度" }),
            notes: [
              h(
                "p",
                { class: "sub" },
                listed.liveIdentityUnknown
                  ? "Grok 的登录文件里没有账号 ID，暂时无法保存这个登录。"
                  : "还没保存",
              ),
            ],
            actions: listed.liveIdentityUnknown
              ? []
              : [
                  h(
                    "button",
                    { class: "btn paper sm", type: "button", onclick: saveCurrent },
                    "保存",
                  ),
                ],
          })
        : null;
      list.replaceChildren(
        ...(unsaved ? [unsaved] : []),
        ...accounts.map(card),
        ...(accounts.length || unsaved
          ? []
          : [
              h(
                "p",
                { class: "empty span-6" },
                listed ? "还没有保存的 Grok 账号" : "后台服务还没准备好，读不到 Grok 账号。",
              ),
            ]),
        key.element,
      );
      list.dataset.accountReady = "true";
    }

    // An expired token: the live one is the Grok CLI's to renew; a saved one is renewed by the CLI
    // once it is switched to (the Hub does not refresh Grok tokens).
    const grokUsageError = (code, current) =>
      code === "USAGE_TOKEN_EXPIRED"
        ? current
          ? "GROK_LIVE_EXPIRED"
          : "GROK_SAVED_EXPIRED"
        : code;

    function refreshOne(account) {
      return h(
        "button",
        {
          class: "btn quiet sm",
          type: "button",
          "aria-label": `刷新 ${account.alias || account.email || "这个账号"} 的额度`,
          onclick: async (event) => {
            event.currentTarget.disabled = true;
            try {
              await call("agents.grokAccounts.usage", { id: account.id });
              failures.delete(account.id);
            } catch (error) {
              failures.set(account.id, (error && error.message) || "USAGE_BAD_RESPONSE");
            }
            if (alive()) await load();
          },
        },
        "刷新",
      );
    }

    function card(account) {
      const stale =
        failures.get(account.id) ||
        (account.loginExpired && !account.lastUsage ? "USAGE_TOKEN_EXPIRED" : null);
      return cards.accountCard({
        name: account.alias || account.email || "Grok 账号",
        onRename: (alias) =>
          call("agents.grokAccounts.rename", { id: account.id, alias }).then((result) => {
            if (!result || !result.ok) throw new Error("RLY0_CORE_UNAVAILABLE");
            return load();
          }),
        facts: [
          account.email && account.email !== account.alias ? account.email : null,
          "xAI 账号",
        ],
        current: account.current && using === "login",
        signedIn: account.current && using !== "login",
        quota: cards.quotaCards(account.lastUsage, {
          updated: true,
          kinds: ["额度"],
          reason: "额度未知：点右上角刷新读取",
          stale: stale ? grokUsageError(stale, account.current) : null,
        }),
        actions: [
          refreshOne(account),
          ...(account.current
            ? []
            : [
                h(
                  "button",
                  {
                    class: "btn paper sm",
                    type: "button",
                    onclick: () =>
                      call("agents.grokAccounts.switch", { id: account.id }).then((r) => {
                        toast(
                          r && r.switched
                            ? `已切换到 ${account.alias || account.email}，新开的 Grok 对话生效${r.expired ? "（Grok 会自动续期这个登录）" : ""}`
                            : "已经是这个账号",
                        );
                        load();
                      }, failed),
                  },
                  "切换到这个",
                ),
              ]),
        ],
        onRemove: () => call("agents.grokAccounts.remove", { id: account.id }).then(() => load()),
        removedText: "已删除保存的账号（当前登录不受影响）",
      });
    }

    load().then(() => {
      if (alive() && accountCount) refresh.refresh();
    });
  }

  /* ---------- Google · Gemini (Antigravity) ---------- */
  const AGY_ERRORS = {
    ANTIGRAVITY_NOT_LOGGED_IN: "Antigravity 还没登录（或登录已失效）",
    ANTIGRAVITY_START_FAILED: "Antigravity 没能运行",
    TIMEOUT: "Antigravity 回答超时",
    USAGE_BAD_RESPONSE: "Antigravity 没有给出额度",
  };
  const MULTI_REASON = "暂不支持多个 Google 账号";
  // agy signed in with a Google Cloud project (Vertex AI, pay as you go): no quota to read.
  const payAsYouGo = (status) => Boolean(status && status.login && status.login.method === "gcp");

  function gemini(root, alive) {
    const list = h("div", { class: "grid compact" });
    const key = cards.keyCard("google", { alive, saveFailed: loginFailed });
    let agent = null;
    let state = null; // agents.antigravity.status / usage reply
    let statusFailed = false;
    let statusLoading = null;
    let stateVersion = 0;
    const refresh = cards.refresher({
      alive,
      run: async () => {
        const version = ++stateVersion;
        const result = await call("agents.antigravity.usage");
        if (!alive() || version !== stateVersion) return 0;
        state = result;
        render();
        if (state && state.error && !state.usage) throw new Error(state.error);
        return state && state.error ? 1 : 0;
      },
    });
    const openLogin = () => {
      if (!agent || !agent.installed) {
        toast("先在「AI 助手」页装好 Antigravity");
        return;
      }
      call("agents.openLogin", { agent: "antigravity" }).then(
        (r) => toast(r.ok ? "已打开终端，按提示在浏览器里登录" : "没能打开终端"),
        failed,
      );
    };
    root.append(
      cards.pageHead({
        intro: "Antigravity 用 Google 账号登录",
        beta: BETA_GEMINI,
        refresh: refresh.element,
        saveCurrent: { reason: MULTI_REASON },
        addItems: [
          {
            icon: LOGIN_ICONS.web,
            title: "网页登录",
            desc: "在浏览器里登录（会替换当前登录）",
            onSelect: openLogin,
          },
          {
            icon: LOGIN_ICONS.file,
            title: "导入登录文件",
            desc: "Sub2API 导出的 Gemini 账号 JSON（只取其中的 Gemini Key）",
            onSelect: () =>
              pickFile((content) =>
                call("agents.officialKeys.importFile", { vendor: "google", content }).then(() => {
                  toast("已从文件导入 Key");
                  key.reload().catch(() => undefined);
                }, loginFailed),
              ),
          },
          {
            icon: LOGIN_ICONS.key,
            title: "官方 API Key",
            desc: "Google AI Studio 的 Gemini Key（AIza…）",
            onSelect: () => key.openForm(),
          },
        ],
      }),
      h(
        "div",
        { class: "grid compact account-auto" },
        cards.autoSwitchCard({ alive, reason: MULTI_REASON }),
      ),
      list,
    );

    function render() {
      const installed = Boolean(state ? state.installed : agent && agent.installed);
      const known = Boolean(state && typeof state.installed === "boolean");
      refresh.setReason(
        known
          ? installed
            ? null
            : "先在「AI 助手」页装好 Antigravity，才能读取额度"
          : "登录状态暂未读到，请重试读取",
      );
      const payg = installed && payAsYouGo(state);
      const login = payg ? state.login : null;
      const usage = payg ? null : state && state.usage;
      const historical = Boolean(usage && state.observationOnly);
      const error = payg ? null : state && state.error;
      // Antigravity has one login, so a working one is the one in use. A project login is
      // signed in by definition (agy only records it after signing in), quota or not.
      const inUse = installed && (payg || (Boolean(usage) && !error && !historical));
      const badge = !known
        ? h("span", { class: "tag" }, statusFailed ? "读取失败" : "读取中")
        : !installed
          ? h("span", { class: "tag" }, "未安装")
          : historical
            ? h("span", { class: "tag" }, "上次查询")
            : inUse
              ? null
              : error === "ANTIGRAVITY_NOT_LOGGED_IN"
                ? h("span", { class: "tag warn" }, "未登录")
                : h("span", { class: "tag" }, "登录状态未知");
      list.replaceChildren(
        cards.accountCard({
          name: historical ? "Antigravity 上次查询" : "Antigravity 当前登录",
          current: inUse,
          facts: [
            !known
              ? statusFailed
                ? "安装和登录状态未知，请重试"
                : "正在读取本机状态"
              : payg
                ? "Google Cloud 项目 · 按量付费"
                : installed
                  ? "Google 账号 · 只有一个登录"
                  : "先在「AI 助手」页装好 Antigravity",
            login && login.project ? `项目 ${login.project}` : null,
            login && login.location ? `地区 ${login.location}` : null,
          ],
          badge,
          quota: payg
            ? cards.quotaCards(null, { value: "不支持", reason: "按量计费，没有额度" })
            : usage
              ? cards.quotaCards(usage, {
                  updated: true,
                  stale: error || null,
                })
              : cards.quotaCards(null, {
                  reason: !known
                    ? statusFailed
                      ? "状态读取失败，请重试读取"
                      : "正在读取本机状态"
                    : !installed
                      ? "装好 Antigravity 后可以读取额度"
                      : error
                        ? `读取失败：${AGY_ERRORS[error] || explain(error)}`
                        : "点刷新读取额度",
                }),
          notes: [
            historical
              ? h("p", { class: "sub" }, "这是上次查询的额度；当前登录尚未核实，点刷新读取当前额度")
              : null,
            state && state.cacheError
              ? h(
                  "p",
                  { class: "warn-text" },
                  "额度已读到，但本地保存失败；下次打开可能需要重新查询",
                )
              : null,
          ],
          actions: [
            !known
              ? h("button", { class: "btn sm", type: "button", onclick: loadStatus }, "重试读取")
              : installed
                ? h(
                    "button",
                    { class: "btn paper sm", type: "button", onclick: openLogin },
                    "登录 / 换账号",
                  )
                : h(
                    "button",
                    { class: "btn sm", type: "button", onclick: () => go("agents") },
                    "去安装",
                  ),
          ],
        }),
        key.element,
      );
    }
    render();
    function loadStatus() {
      if (statusLoading) return statusLoading;
      const version = ++stateVersion;
      call("agents.antigravity.cached")
        .then((cached) => {
          if (!alive() || version !== stateVersion || !cached) return;
          if (payAsYouGo(cached)) {
            state = { ...(state || {}), ...cached };
            render();
            return;
          }
          if (!cached.usage) return;
          if (state && state.error === "ANTIGRAVITY_NOT_LOGGED_IN") return;
          state = { ...(state || {}), ...cached, observationOnly: true };
          refresh.stamp(cached.usage.fetchedAt * 1000);
          render();
          list.dataset.accountReady = "true";
        })
        .catch(() => undefined);
      statusLoading = call("agents.antigravity.status")
        .catch(() => null)
        .then((status) => {
          if (!alive() || version !== stateVersion) return;
          agent = status;
          state = status || state;
          statusFailed = !status;
          if (state && state.usage && state.usage.fetchedAt)
            refresh.stamp(state.usage.fetchedAt * 1000);
          render();
          list.dataset.accountReady = "true";
        })
        .finally(() => {
          statusLoading = null;
        });
      return statusLoading;
    }
    loadStatus();
  }

  return { grok, gemini };
};
