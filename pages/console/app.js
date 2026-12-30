(() => {
  "use strict";

  const bridge = window.AstrBotPluginPage;
  const I18N_PREFIX = "pages.console";
  const VIEWS = ["settings", "tests", "history"];
  const MODE_ASTRBOT = "astrbot";
  const MODE_DIRECT = "openai_compatible";
  const DIRECT_PROVIDER_IDS = new Set(["openai-compatible", "manual-openai-compatible"]);
  const HISTORY_PAGE_SIZE = 20;

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));

  const el = {
    tabs: $$(".tab"),
    views: $$(".view"),
    dirtyBadge: $("#tab-dirty"),
    statusInterrupt: $("#status-interrupt"),
    statusMute: $("#status-mute"),
    form: $("#settings-form"),
    modeInputs: $$('input[name="mode"]'),
    modeFields: $$("[data-mode]"),
    timeoutPill: $("#timeout-pill"),
    provider: $("#provider"),
    apiBase: $("#api-base"),
    apiKey: $("#api-key"),
    apiKeyState: $("#api-key-state"),
    apiKeyClear: $("#api-key-clear"),
    model: $("#model"),
    modelOptions: $("#model-options"),
    modelHint: $("#model-hint"),
    settingsFeedback: $("#settings-feedback"),
    settingsReset: $("#settings-reset"),
    settingsSave: $("#settings-save"),
    testsUnsaved: $("#tests-unsaved"),
    tests: $$(".test"),
    segments: $$(".segment"),
    historyKind: $("#history-kind"),
    historyRefresh: $("#history-refresh"),
    historyClear: $("#history-clear"),
    historyFeedback: $("#history-feedback"),
    historyRange: $("#history-range"),
    historyRows: $("#history-rows"),
    historyEmpty: $("#history-empty"),
    historyPrev: $("#history-prev"),
    historyNext: $("#history-next"),
    historyPage: $("#history-page"),
    sums: {
      total: $("#sum-total"),
      success: $("#sum-success"),
      fallback: $("#sum-fallback"),
      failed: $("#sum-failed"),
    },
    bars: {
      success: $("#bar-success"),
      fallback: $("#bar-fallback"),
      failed: $("#bar-failed"),
    },
  };

  const state = {
    saved: null,
    ready: false,
    busy: false,
    modelRequest: 0,
    providerModels: new Map(),
    history: { window: "24h", kind: "all", page: 1, totalPages: 1, request: 0, data: null },
    testResults: new Map(),
    notices: new Map(),
  };

  // ---------- 文案 ----------

  function t(key, values = {}, fallback = "") {
    const template = bridge?.t?.(`${I18N_PREFIX}.${key}`, fallback) || fallback || key;
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      Object.hasOwn(values, name) ? String(values[name]) : match
    ));
  }

  function applyTranslations() {
    document.documentElement.lang = bridge?.getLocale?.() || "zh-CN";
    document.title = t("title", {}, document.title);
    $$("[data-i18n]").forEach((node) => {
      node.textContent = t(node.dataset.i18n, {}, node.textContent);
    });
    $$("[data-i18n-placeholder]").forEach((node) => {
      node.placeholder = t(node.dataset.i18nPlaceholder, {}, node.placeholder);
    });
    $$("[data-i18n-aria-label]").forEach((node) => {
      node.setAttribute(
        "aria-label",
        t(node.dataset.i18nAriaLabel, {}, node.getAttribute("aria-label") || ""),
      );
    });
  }

  function errorMessage(error) {
    return error instanceof Error && error.message ? error.message : t("common.error");
  }

  function setFeedback(node, message = "", tone = "") {
    state.notices.delete(node);
    node.textContent = message;
    if (tone) {
      node.dataset.tone = tone;
    } else {
      delete node.dataset.tone;
    }
  }

  function localize(node, key) {
    node.setAttribute("data-i18n", key);
    node.textContent = t(key);
  }

  function showNotice(node, key, tone = "", values = {}) {
    setFeedback(node, t(key, values), tone);
    state.notices.set(node, { key, values });
  }

  // ---------- 标签页 ----------

  function selectView(view, { focus = false, updateHash = true } = {}) {
    const selected = VIEWS.includes(view) ? view : VIEWS[0];
    el.tabs.forEach((tab) => {
      const active = tab.dataset.view === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) {
        tab.focus();
      }
    });
    el.views.forEach((view) => {
      view.hidden = view.id !== `view-${selected}`;
    });
    if (updateHash && window.history?.replaceState) {
      window.history.replaceState(null, "", `#${selected}`);
    }
    if (selected === "history" && state.ready) {
      void loadHistory();
    }
  }

  function viewFromHash() {
    return (window.location?.hash || "").replace(/^#/, "");
  }

  function bindTabs() {
    el.tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => selectView(tab.dataset.view));
      tab.addEventListener("keydown", (event) => {
        const keys = { ArrowLeft: -1, ArrowRight: 1, Home: "first", End: "last" };
        if (!(event.key in keys)) {
          return;
        }
        event.preventDefault();
        const step = keys[event.key];
        const next = step === "first"
          ? 0
          : step === "last"
            ? el.tabs.length - 1
            : (index + step + el.tabs.length) % el.tabs.length;
        selectView(el.tabs[next].dataset.view, { focus: true });
      });
    });
  }

  // ---------- 功能状态 ----------

  function renderFeature(node, enabled) {
    node.dataset.state = enabled ? "on" : "off";
    node.querySelector(".feature-state").textContent = t(enabled ? "status.on" : "status.off");
    node.title = t("status.hint");
  }

  function renderFeatures(features = {}) {
    renderFeature(el.statusInterrupt, Boolean(features.intelligent_interrupt_enabled));
    renderFeature(el.statusMute, Boolean(features.intelligent_mute_enabled));
  }

  // ---------- 供应商设置 ----------

  function currentMode() {
    return el.modeInputs.find((input) => input.checked)?.value || MODE_ASTRBOT;
  }

  function setMode(mode) {
    el.modeInputs.forEach((input) => {
      input.checked = input.value === mode;
    });
  }

  function draft() {
    const mode = currentMode();
    return {
      mode,
      provider_id: el.provider.value.trim(),
      api_base: el.apiBase.value.trim(),
      model: el.model.value.trim(),
      api_key: mode === MODE_DIRECT ? el.apiKey.value.trim() : "",
    };
  }

  function isDirty() {
    if (!state.saved) {
      return false;
    }
    const current = draft();
    const saved = state.saved;
    return current.mode !== saved.mode
      || current.provider_id !== (saved.provider_id || "")
      || current.api_base !== (saved.api_base || "")
      || current.model !== (saved.model || "")
      || current.api_key !== "";
  }

  function option(value, label) {
    const node = document.createElement("option");
    node.value = value;
    node.textContent = label;
    return node;
  }

  function renderProviders(saved, selected = saved.provider_id || "") {
    const providers = Array.isArray(saved.providers) ? saved.providers : [];
    el.provider.replaceChildren(option("", t("settings.provider.follow_session")));
    providers.forEach((provider) => {
      el.provider.append(option(provider.id, provider.label || provider.id));
    });
    if (selected && !providers.some(({ id }) => id === selected)) {
      el.provider.append(option(selected, t("settings.provider.missing", { id: selected })));
    }
    el.provider.value = selected;
    state.providerModels = new Map(
      providers.map((provider) => [provider.id, provider.current_model || ""]),
    );
  }

  function renderModeFields() {
    const mode = currentMode();
    const direct = mode === MODE_DIRECT;
    el.modeFields.forEach((field) => {
      field.hidden = field.dataset.mode !== mode;
    });
    el.model.placeholder = t(direct ? "settings.model.placeholder_direct" : "settings.model.placeholder_astrbot");
    el.model.required = direct;
    const keySaved = Boolean(state.saved?.api_key_configured);
    el.apiKeyState.dataset.state = keySaved ? "saved" : "empty";
    el.apiKeyState.textContent = t(keySaved ? "settings.api_key.saved" : "settings.api_key.empty");
    el.apiKey.placeholder = t(keySaved ? "settings.api_key.placeholder_saved" : "settings.api_key.placeholder_empty");
    el.apiKeyClear.hidden = !keySaved;
    renderModelHint();
  }

  function renderModelHint(message = "") {
    if (message) {
      el.modelHint.textContent = message;
      return;
    }
    if (currentMode() === MODE_DIRECT) {
      el.modelHint.textContent = t("settings.model.hint_direct");
      return;
    }
    const currentModel = state.providerModels.get(el.provider.value);
    el.modelHint.textContent = currentModel
      ? `${t("settings.model.hint_astrbot")} ${t("settings.model.current", { model: currentModel })}`
      : t("settings.model.hint_astrbot");
  }

  function renderDirty() {
    const dirty = isDirty();
    el.dirtyBadge.hidden = !dirty;
    el.testsUnsaved.hidden = !dirty;
    el.settingsReset.hidden = !dirty;
    el.settingsSave.disabled = state.busy || !dirty;
    if (dirty) {
      showNotice(el.settingsFeedback, "settings.dirty", "dirty");
    } else if (el.settingsFeedback.dataset.tone === "dirty") {
      setFeedback(el.settingsFeedback);
    }
  }

  function setFormBusy(busy) {
    state.busy = busy;
    const locked = busy || !state.saved;
    el.modeInputs.forEach((input) => {
      input.disabled = locked;
    });
    el.provider.disabled = locked || state.saved?.provider_catalog_available === false;
    [el.apiBase, el.apiKey, el.model, el.apiKeyClear, el.settingsReset].forEach((node) => {
      node.disabled = locked;
    });
    renderDirty();
  }

  function renderSettings(saved) {
    state.saved = saved;
    setMode(saved.mode === MODE_DIRECT ? MODE_DIRECT : MODE_ASTRBOT);
    renderProviders(saved);
    el.apiBase.value = saved.api_base || "";
    el.apiKey.value = "";
    el.model.value = saved.model || "";
    el.timeoutPill.hidden = !Number.isFinite(saved.timeout_seconds);
    renderSettingsLabels(saved);
    setFormBusy(false);
    void loadModels();
    if (saved.provider_catalog_available === false) {
      showNotice(el.settingsFeedback, "settings.provider.unavailable", "error");
    }
  }

  function renderSettingsLabels(saved) {
    el.timeoutPill.textContent = t("settings.timeout", { seconds: saved.timeout_seconds });
    renderFeatures(saved.features);
    renderModeFields();
  }

  async function loadSettings() {
    setFeedback(el.historyFeedback);
    try {
      const data = await bridge.apiGet("console/config", { include_provider_catalog: "1" });
      renderSettings(data);
      if (data.history?.available === false) {
        setFeedback(el.historyFeedback, data.history.message || t("history.unavailable"), "error");
      }
    } catch (error) {
      setFormBusy(false);
      setFeedback(el.settingsFeedback, errorMessage(error), "error");
    }
  }

  async function loadModels() {
    const request = ++state.modelRequest;
    el.modelOptions.replaceChildren();
    const providerId = el.provider.value;
    if (currentMode() !== MODE_ASTRBOT || !providerId) {
      renderModelHint();
      return;
    }
    renderModelHint(t("settings.model.loading"));
    try {
      const data = await bridge.apiGet("console/models", { provider_id: providerId });
      if (request !== state.modelRequest) {
        return;
      }
      (Array.isArray(data.models) ? data.models : []).forEach((model) => {
        el.modelOptions.append(option(model, model));
      });
      renderModelHint();
    } catch {
      if (request === state.modelRequest) {
        renderModelHint(t("settings.model.unavailable"));
      }
    }
  }

  async function saveSettings({ clearKey = false } = {}) {
    if (!state.saved) {
      showNotice(el.settingsFeedback, "settings.not_loaded", "error");
      return;
    }
    const body = draft();
    if (
      body.mode === MODE_DIRECT
      && (!body.api_base || !body.model || (!body.api_key && !state.saved.api_key_configured && !clearKey))
    ) {
      showNotice(el.settingsFeedback, "settings.direct_incomplete", "error");
      return;
    }
    if (clearKey) {
      body.api_key = "";
    } else if (!body.api_key) {
      delete body.api_key;
    }
    setFormBusy(true);
    showNotice(el.settingsFeedback, "settings.saving");
    try {
      const data = await bridge.apiPost("console/config", body);
      // 直连保存不查询 AstrBot 目录，空列表不代表先前加载的供应商已失效。
      if (data.mode === MODE_DIRECT && !data.provider_catalog_available) {
        data.providers = state.saved.providers;
        data.provider_catalog_available = state.saved.provider_catalog_available;
      }
      renderSettings(data);
      showNotice(el.settingsFeedback, "settings.saved", "success");
    } catch (error) {
      setFormBusy(false);
      setFeedback(el.settingsFeedback, errorMessage(error), "error");
    }
  }

  function resetSettings() {
    if (state.saved) {
      renderSettings(state.saved);
      setFeedback(el.settingsFeedback);
    }
  }

  // AstrBot 的沙盒 iframe 不允许 window.confirm。
  function confirmAction(prefix, action) {
    const dialog = $("#confirmation");
    const submit = $("#confirm-action");
    localize($("#confirm-message"), `${prefix}.clear_confirm`);
    localize(submit, `${prefix}.clear`);
    submit.onclick = () => {
      dialog.close();
      void action();
    };
    dialog.showModal();
  }

  function bindSettings() {
    el.form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!el.settingsSave.disabled) {
        void saveSettings();
      }
    });
    el.modeInputs.forEach((input) => {
      input.addEventListener("change", () => {
        renderModeFields();
        renderDirty();
        void loadModels();
      });
    });
    el.provider.addEventListener("change", () => {
      renderDirty();
      void loadModels();
    });
    [el.apiBase, el.apiKey, el.model].forEach((input) => {
      input.addEventListener("input", renderDirty);
    });
    el.settingsReset.addEventListener("click", resetSettings);
    el.apiKeyClear.addEventListener("click", () => {
      confirmAction("settings.api_key", () => saveSettings({ clearKey: true }));
    });
  }

  // ---------- 生成测试 ----------

  function tag(text, mono = false) {
    const node = document.createElement("span");
    node.className = mono ? "tag tag-mono" : "tag";
    node.textContent = text;
    return node;
  }

  function chatMessage(text, { error = false, meta = [] } = {}) {
    const message = document.createElement("div");
    message.className = error ? "message is-error" : "message";
    const avatar = document.createElement("span");
    avatar.className = "message-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = error ? "!" : t("tests.avatar");
    const name = document.createElement("span");
    name.className = "message-name";
    name.textContent = t("tests.bot");
    const bubble = document.createElement("p");
    bubble.className = "message-bubble";
    bubble.textContent = text;
    message.append(avatar, name, bubble);
    if (meta.length) {
      const footer = document.createElement("div");
      footer.className = "message-meta";
      footer.append(...meta);
      message.append(footer);
    }
    return message;
  }

  function providerLabel(providerId) {
    if (!providerId) {
      return t("common.none");
    }
    return DIRECT_PROVIDER_IDS.has(providerId) ? t("history.provider.openai_compatible") : providerId;
  }

  function renderTestResult(card, { data, error }) {
    const chat = card.querySelector(".chat");
    if (data) {
      chat.replaceChildren(chatMessage(data.text || "", {
        meta: [
          tag(providerLabel(data.provider_id)),
          tag(data.model || t("history.provider.default_model"), Boolean(data.model)),
          tag(t("tests.latency", { latency: data.latency_ms ?? 0 })),
        ],
      }));
    } else {
      chat.replaceChildren(chatMessage(
        t("tests.failed", { message: errorMessage(error) }),
        { error: true },
      ));
    }
  }

  async function runTest(card) {
    const kind = card.dataset.kind;
    const button = card.querySelector(".test-run");
    button.disabled = true;
    localize(button, "tests.running");
    card.classList.add("is-running");
    try {
      const data = await bridge.apiPost(`console/test/${kind}`, {});
      state.testResults.set(card, { data });
    } catch (error) {
      state.testResults.set(card, { error });
    } finally {
      card.classList.remove("is-running");
      button.disabled = false;
      localize(button, "tests.rerun");
      renderTestResult(card, state.testResults.get(card));
      if (!$("#view-history").hidden) {
        void loadHistory();
      }
    }
  }

  function bindTests() {
    el.tests.forEach((card) => {
      card.querySelector(".test-run").addEventListener("click", () => {
        void runTest(card);
      });
    });
  }

  // ---------- 调用记录 ----------

  function formatTime(ms) {
    if (!Number.isFinite(ms)) {
      return t("common.none");
    }
    return new Intl.DateTimeFormat(bridge?.getLocale?.() || "zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  }

  function cell(row, content, className = "") {
    const td = document.createElement("td");
    if (className) {
      td.className = className;
    }
    if (content && typeof content === "object") {
      td.append(content);
    } else {
      td.textContent = content;
    }
    row.append(td);
    return td;
  }

  function outcomeBadge(record) {
    const badge = document.createElement("span");
    badge.className = "outcome";
    badge.dataset.outcome = record.outcome;
    const label = t(`history.outcome.${record.outcome}`, {}, record.outcome);
    badge.textContent = record.failure_code
      ? t("history.failure_label", {
        label, reason: t(`history.failure.${record.failure_code}`, {}, record.failure_code),
      })
      : label;
    return badge;
  }

  function detailList(record) {
    const list = document.createElement("dl");
    list.className = "details";
    const add = (key, value, wide = false) => {
      if (value === null || value === undefined || value === "") {
        return;
      }
      const item = document.createElement("div");
      if (wide) {
        item.className = "detail-wide";
      }
      const dt = document.createElement("dt");
      dt.textContent = t(`history.detail.${key}`);
      const dd = document.createElement("dd");
      dd.textContent = String(value);
      item.append(dt, dd);
      list.append(item);
    };
    add("message_text", record.message_text, true);
    add("prompt", record.prompt, true);
    add("completion", record.completion, true);
    if (Number.isInteger(record.mute_duration_seconds)) {
      add("mute_duration", t("history.detail.seconds", { value: record.mute_duration_seconds }));
    }
    if (Number.isInteger(record.repeat_user_count)) {
      add("repeat_user_count", t("history.detail.people", { value: record.repeat_user_count }));
    }
    return list;
  }

  function setExpanded(row, expanded) {
    row.classList.toggle("is-open", expanded);
    row.querySelector("button").setAttribute("aria-expanded", String(expanded));
    row.nextElementSibling.hidden = !expanded;
  }

  function renderRecords(records) {
    el.historyRows.replaceChildren();
    el.historyEmpty.hidden = records.length > 0;
    records.forEach((record, index) => {
      const detailId = `record-${index}`;
      const row = document.createElement("tr");
      row.className = "record";
      const kind = t(`history.kind.${record.kind}`, {}, record.kind);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "record-toggle";
      toggle.textContent = formatTime(record.occurred_at_ms);
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", detailId);
      toggle.setAttribute("aria-label", t("history.detail.toggle", {
        time: toggle.textContent, kind, number: index + 1,
      }));
      cell(row, toggle);
      cell(row, kind);
      cell(row, t(`history.source.${record.source}`, {}, record.source), "cell-muted");
      cell(row, outcomeBadge(record));
      const model = record.model || t("history.provider.default_model");
      cell(row, `${providerLabel(record.provider_id)} / ${model}`, "cell-mono");
      cell(row, record.group_id || t("common.none"), "cell-mono");
      cell(row, `${record.latency_ms ?? 0} ms`, "numeric cell-muted");

      const detail = document.createElement("tr");
      detail.className = "detail-row";
      detail.id = detailId;
      detail.hidden = true;
      const detailCell = cell(detail, detailList(record));
      detailCell.colSpan = 7;

      row.addEventListener("click", () => {
        const previous = el.historyRows.querySelector(".record.is-open");
        if (previous) setExpanded(previous, false);
        if (row !== previous) setExpanded(row, true);
      });
      el.historyRows.append(row, detail);
    });
  }

  function renderSummary(summary = {}) {
    const total = Number(summary.total) || 0;
    el.sums.total.textContent = String(total);
    ["success", "fallback", "failed"].forEach((outcome) => {
      const count = Number(summary[outcome]) || 0;
      el.sums[outcome].textContent = String(count);
      el.bars[outcome].style.width = total ? `${(count / total) * 100}%` : "0";
    });
  }

  function renderRange(range) {
    el.historyRange.textContent = range
      ? t("history.range", {
        start: range.start_display || formatTime(range.start_at_ms),
        end: range.end_display || formatTime(range.end_at_ms),
        timezone: range.timezone || "UTC",
      })
      : "";
  }

  function renderHistoryLabels(data) {
    renderRange(data.range);
    renderRecords(Array.isArray(data.records) ? data.records : []);
    el.historyPage.textContent = t("history.pagination.page", {
      page: data.pagination?.page || 1,
      total: state.history.totalPages,
    });
  }

  function renderHistory(data) {
    const history = state.history;
    history.data = data;
    history.totalPages = data.pagination?.total_pages || 1;
    history.page = data.pagination?.page || 1;
    el.historyPrev.disabled = history.page <= 1;
    el.historyNext.disabled = history.page >= history.totalPages;
    renderSummary(data.summary);
    renderHistoryLabels(data);
  }

  async function loadHistory() {
    const request = ++state.history.request;
    el.historyRefresh.disabled = true;
    showNotice(el.historyFeedback, "history.loading");
    try {
      const data = await bridge.apiGet("console/history", {
        window: state.history.window,
        kind: state.history.kind,
        page: state.history.page,
        page_size: HISTORY_PAGE_SIZE,
      });
      if (request !== state.history.request) {
        return false;
      }
      renderHistory(data);
      setFeedback(el.historyFeedback);
      return true;
    } catch (error) {
      if (request !== state.history.request) {
        return false;
      }
      renderHistory({});
      setFeedback(el.historyFeedback, errorMessage(error), "error");
      return false;
    } finally {
      if (request === state.history.request) {
        el.historyRefresh.disabled = false;
      }
    }
  }

  async function clearHistory() {
    el.historyClear.disabled = true;
    showNotice(el.historyFeedback, "history.clearing");
    try {
      const data = await bridge.apiPost("console/history/clear", {});
      state.history.page = 1;
      if (await loadHistory()) {
        showNotice(el.historyFeedback, "history.cleared", "success", {
          count: Number(data?.deleted) || 0,
        });
      }
    } catch (error) {
      setFeedback(el.historyFeedback, errorMessage(error), "error");
    } finally {
      el.historyClear.disabled = false;
    }
  }

  function bindHistory() {
    el.segments.forEach((segment) => {
      segment.addEventListener("click", () => {
        state.history.window = segment.dataset.window;
        state.history.page = 1;
        el.segments.forEach((other) => {
          other.setAttribute("aria-pressed", String(other === segment));
        });
        void loadHistory();
      });
    });
    el.historyKind.addEventListener("change", () => {
      state.history.kind = el.historyKind.value;
      state.history.page = 1;
      void loadHistory();
    });
    el.historyRefresh.addEventListener("click", () => {
      void loadHistory();
    });
    el.historyClear.addEventListener("click", () => confirmAction("history", clearHistory));
    el.historyPrev.addEventListener("click", () => {
      if (state.history.page > 1) {
        state.history.page -= 1;
        void loadHistory();
      }
    });
    el.historyNext.addEventListener("click", () => {
      if (state.history.page < state.history.totalPages) {
        state.history.page += 1;
        void loadHistory();
      }
    });
  }

  // ---------- 启动 ----------

  async function start() {
    applyTranslations();
    bindTabs();
    bindSettings();
    bindTests();
    bindHistory();
    $("#confirm-cancel").addEventListener("click", () => $("#confirmation").close());
    setFormBusy(false);
    selectView(viewFromHash(), { updateHash: false });
    window.addEventListener?.("hashchange", () => {
      selectView(viewFromHash(), { updateHash: false });
    });
    if (!bridge) {
      setFeedback(el.settingsFeedback, t("common.bridge_missing"), "error");
      return;
    }
    bridge.onContext?.(() => {
      if (state.ready && bridge.getLocale?.() === document.documentElement.lang) return;
      applyTranslations();
      if (state.saved) {
        renderProviders(state.saved, el.provider.value);
        renderSettingsLabels(state.saved);
      }
      state.notices.forEach(({ key, values }, node) => {
        node.textContent = t(key, values);
      });
      state.testResults.forEach((result, card) => renderTestResult(card, result));
      if (state.history.data) {
        const rows = Array.from(el.historyRows.querySelectorAll(".record"));
        const open = rows.findIndex((row) => row.classList.contains("is-open"));
        const focused = rows.findIndex((row) => row.querySelector("button") === document.activeElement);
        renderHistoryLabels(state.history.data);
        const translated = el.historyRows.querySelectorAll(".record");
        if (open >= 0) setExpanded(translated[open], true);
        if (focused >= 0) translated[focused].querySelector("button").focus();
      }
    });
    try {
      await bridge.ready();
    } catch (error) {
      setFeedback(el.settingsFeedback, errorMessage(error), "error");
      return;
    }
    state.ready = true;
    await loadSettings();
    if (!$("#view-history").hidden) {
      await loadHistory();
    }
  }

  void start();
})();
