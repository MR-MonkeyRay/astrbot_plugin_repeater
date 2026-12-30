// 以真实 index.html 构建最小 DOM，驱动 pages/console/app.js 验证主要交互。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const VOID_TAGS = new Set(["input", "meta", "link", "br", "img", "rect", "path"]);

class ClassList {
  constructor(owner) {
    this.owner = owner;
  }

  get names() {
    return new Set(this.owner.className.split(/\s+/).filter(Boolean));
  }

  set(names) {
    this.owner.className = Array.from(names).join(" ");
  }

  contains(name) {
    return this.names.has(name);
  }

  add(name) {
    const names = this.names;
    names.add(name);
    this.set(names);
  }

  remove(name) {
    const names = this.names;
    names.delete(name);
    this.set(names);
  }

  toggle(name, force) {
    const enabled = force === undefined ? !this.contains(name) : Boolean(force);
    if (enabled) {
      this.add(name);
    } else {
      this.remove(name);
    }
    return enabled;
  }
}

class Element {
  constructor(tagName = "div", attributes = {}) {
    this.tagName = tagName;
    this.attributes = new Map();
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.classList = new ClassList(this);
    this.text = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.required = false;
    this.value = "";
    this.placeholder = "";
    this.tabIndex = 0;
    this.colSpan = 1;
    Object.entries(attributes).forEach(([name, value]) => this.setAttribute(name, value));
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    else if (name === "class") this.className = String(value);
    else if (name === "hidden") this.hidden = true;
    else if (name === "disabled") this.disabled = true;
    else if (name === "checked") this.checked = true;
    else if (name === "value") this.value = String(value);
    else if (name === "placeholder") this.placeholder = String(value);
    else if (name === "tabindex") this.tabIndex = Number(value);
    else if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      this.dataset[key] = String(value);
    }
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  get textContent() {
    return this.children.length
      ? this.children.map((child) => child.textContent).join("")
      : this.text;
  }

  set textContent(value) {
    this.children = [];
    this.text = String(value);
  }

  get nextElementSibling() {
    const siblings = this.parent?.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  append(...nodes) {
    nodes.forEach((node) => {
      node.parent = this;
      this.children.push(node);
    });
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  dispatch(type, event = {}) {
    return this.listeners.get(type)?.({ preventDefault() {}, target: this, ...event });
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  click() {
    if (this.disabled) return undefined;
    if (this.onclick) return this.onclick();
    for (let node = this; node; node = node.parent) {
      if (node.listeners.has("click")) return node.dispatch("click", { target: this });
    }
  }

  focus() {
    document.activeElement = this;
  }

  matches(selector) {
    return selector.split(",").some((part) => matchesCompound(this, part.trim()));
  }

  descendants() {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  querySelectorAll(selector) {
    return this.descendants().filter((node) => node.matches(selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesCompound(node, selector) {
  const pattern = /([#.]?[\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let match;
  while ((match = pattern.exec(selector))) {
    const [, simple, attribute, expected] = match;
    if (attribute) {
      const value = node.getAttribute(attribute);
      if (value === null || (expected !== undefined && value !== expected)) return false;
    } else if (simple.startsWith("#")) {
      if (node.id !== simple.slice(1)) return false;
    } else if (simple.startsWith(".")) {
      if (!node.classList.contains(simple.slice(1))) return false;
    } else if (node.tagName !== simple) {
      return false;
    }
  }
  return true;
}

function parseHtml(html) {
  const root = new Element("#root");
  const stack = [root];
  const tokens = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
  let token;
  while ((token = tokens.exec(html))) {
    const [, closing, opening, rawAttributes, selfClosing, text] = token;
    const current = stack[stack.length - 1];
    if (closing) {
      stack.pop();
    } else if (opening) {
      const attributes = {};
      for (const [, name, value] of (rawAttributes || "").matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
        attributes[name] = value ?? "";
      }
      const node = new Element(opening.toLowerCase(), attributes);
      current.append(node);
      if (!selfClosing && !VOID_TAGS.has(node.tagName)) stack.push(node);
    } else if (text && text.trim() && !["script", "style"].includes(current.tagName)) {
      current.text += text.trim();
    }
  }
  root.descendants()
    .filter((node) => node.tagName === "select")
    .forEach((select) => {
      select.value = select.querySelector("option")?.value || "";
    });
  return root;
}

const root = parseHtml(readFileSync("pages/console/index.html", "utf8"));
const html = root.querySelector("html");

globalThis.Node = Element;
globalThis.document = {
  activeElement: null,
  documentElement: html,
  title: "",
  createElement: (tagName) => new Element(tagName),
  querySelector: (selector) => root.querySelector(selector),
  querySelectorAll: (selector) => root.querySelectorAll(selector),
};
const $ = (selector) => {
  const node = root.querySelector(selector);
  assert.ok(node, `missing ${selector}`);
  return node;
};

// ---------- 模拟 AstrBot Page bridge ----------

const messages = Object.fromEntries(["zh-CN", "en-US"].map((locale) => [
  locale, JSON.parse(readFileSync(`.astrbot-plugin/i18n/${locale}.json`, "utf8")),
]));
let locale = "zh-CN";
let contextChanged;
function changeLocale(nextLocale) {
  locale = nextLocale;
  contextChanged({ locale });
}

const savedPayload = (overrides = {}) => ({
  mode: "openai_compatible",
  provider_id: "provider-a",
  model: "direct-model",
  api_base: "https://direct.example/v1",
  api_key_configured: true,
  timeout_seconds: 15,
  provider_exists: true,
  provider_catalog_available: true,
  providers: [
    { id: "provider-a", label: "provider-a", current_model: "model-a" },
    { id: "provider-b", label: "provider-b", current_model: "" },
  ],
  features: {
    intelligent_interrupt_enabled: true,
    intelligent_mute_enabled: false,
    mute_enabled: true,
  },
  history: { available: true, message: null },
  ...overrides,
});

const historyRecords = [
  {
    id: 1,
    occurred_at_ms: 0,
    kind: "interrupt",
    source: "runtime",
    outcome: "success",
    provider_id: "provider-a",
    model: "model-a",
    group_id: "10001",
    latency_ms: 7,
    message_text: "今晚吃什么",
    prompt: "first prompt",
    completion: "first reply",
    repeat_user_count: 3,
  },
  {
    id: 2,
    occurred_at_ms: 1,
    kind: "proxy_mute",
    source: "manual_test",
    outcome: "failed",
    failure_code: "timeout",
    provider_id: "openai-compatible",
    model: "",
    group_id: null,
    mute_duration_seconds: 60,
    latency_ms: 15000,
    prompt: "second prompt",
    completion: null,
  },
];

let current = savedPayload();
const calls = { configPosts: [], history: [], models: [], clears: 0, tests: [] };
let failNextConfigPost = false;
let historyCleared = false;
let holdHistory;

globalThis.window = {
  location: { hash: "" },
  history: { replaceState: (_state, _title, url) => { window.location.hash = url; } },
  addEventListener() {},
  AstrBotPluginPage: {
    ready: async () => {},
    getLocale: () => locale,
    onContext: (handler) => {
      contextChanged = handler;
      handler({ locale, isDark: false });
    },
    t: (key, fallback) => {
      const value = key.split(".").reduce((node, part) => node?.[part], messages[locale]);
      return typeof value === "string" ? value : fallback;
    },
    apiGet: async (endpoint, params) => {
      if (endpoint === "console/config") {
        assert.equal(params.include_provider_catalog, "1");
        return current;
      }
      if (endpoint === "console/models") {
        calls.models.push(params.provider_id);
        return { provider_id: params.provider_id, models: ["model-a", "model-b"] };
      }
      if (endpoint === "console/history") {
        calls.history.push({ ...params });
        if (holdHistory) await holdHistory;
        return {
          summary: historyCleared
            ? { total: 0 }
            : { total: 2, success: 1, fallback: 0, failed: 1 },
          range: null,
          records: historyCleared ? [] : historyRecords,
          pagination: { page: params.page, total_pages: historyCleared ? 1 : 2 },
        };
      }
      throw new Error(`unexpected GET ${endpoint}`);
    },
    apiPost: async (endpoint, body) => {
      if (endpoint === "console/config") {
        calls.configPosts.push(body);
        if (failNextConfigPost) {
          failNextConfigPost = false;
          throw new Error("save failed");
        }
        current = savedPayload({
          mode: body.mode,
          provider_id: body.provider_id,
          model: body.model,
          api_base: body.api_base,
          api_key_configured: Object.hasOwn(body, "api_key")
            ? Boolean(body.api_key)
            : current.api_key_configured,
        });
        return body.mode === "openai_compatible"
          ? { ...current, provider_catalog_available: false, providers: [] }
          : current;
      }
      if (endpoint.startsWith("console/test/")) {
        const kind = endpoint.slice("console/test/".length);
        calls.tests.push(kind);
        if (kind === "mute") {
          throw new Error("LLM 调用超时");
        }
        return { text: `${kind} reply`, prompt: "p", provider_id: "provider-a", model: "", latency_ms: 42 };
      }
      if (endpoint === "console/history/clear") {
        calls.clears += 1;
        historyCleared = true;
        return { deleted: 2 };
      }
      throw new Error(`unexpected POST ${endpoint}`);
    },
  },
};

const settle = async () => {
  for (let index = 0; index < 10; index += 1) {
    await new Promise(setImmediate);
  }
};

eval(readFileSync("pages/console/app.js", "utf8"));
await settle();

// ---------- 初始渲染 ----------

assert.equal($("#view-settings").hidden, false);
assert.equal($("#view-tests").hidden, true);
assert.equal($("#status-interrupt").dataset.state, "on");
assert.equal($("#status-mute").dataset.state, "off");
assert.equal($('input[value="openai_compatible"]').checked, true);
assert.equal($("#field-provider").hidden, true);
assert.equal($("#field-api-base").hidden, false);
assert.equal($("#api-base").value, "https://direct.example/v1");
assert.equal($("#api-key-state").dataset.state, "saved");
assert.equal($("#api-key-clear").hidden, false);
assert.equal($("#timeout-pill").textContent, "超时 15 秒");
assert.equal($("#settings-save").disabled, true, "nothing to save before edits");
assert.deepEqual(calls.models, [], "direct mode does not query model candidates");

// ---------- 标签页与键盘导航 ----------

$("#tab-tests").click();
assert.equal($("#view-tests").hidden, false);
assert.equal($("#view-settings").hidden, true);
assert.equal($("#tab-tests").getAttribute("aria-selected"), "true");
$("#tab-tests").dispatch("keydown", { key: "ArrowLeft" });
assert.equal($("#view-settings").hidden, false);
assert.equal($("#tab-settings").tabIndex, 0);
assert.equal(document.activeElement, $("#tab-settings"));

// ---------- 切换接入方式：未保存提示、模型候选、撤销 ----------

const astrbotMode = $('input[value="astrbot"]');
astrbotMode.checked = true;
$('input[value="openai_compatible"]').checked = false;
astrbotMode.dispatch("change");
await settle();
assert.equal($("#field-provider").hidden, false);
assert.equal($("#field-api-key").hidden, true);
assert.equal($("#provider").value, "provider-a");
assert.deepEqual(calls.models, ["provider-a"]);
assert.equal($("#model-options").children.length, 2);
assert.match($("#model-hint").textContent, /model-a/);
assert.equal($("#settings-save").disabled, false);
assert.equal($("#tab-dirty").hidden, false);
assert.equal($("#tests-unsaved").hidden, false);
assert.equal($("#settings-feedback").dataset.tone, "dirty");

$("#settings-reset").click();
await settle();
assert.equal($('input[value="openai_compatible"]').checked, true);
assert.equal($("#settings-save").disabled, true);
assert.equal($("#tab-dirty").hidden, true);

// ---------- 保存：失败保留输入，成功后不回显 Key ----------

$("#api-key").value = "new-key";
$("#api-key").dispatch("input");
failNextConfigPost = true;
await $("#settings-form").dispatch("submit");
await settle();
assert.equal(calls.configPosts.at(-1).api_key, "new-key");
assert.equal($("#settings-feedback").textContent, "save failed");
assert.equal($("#api-key").value, "new-key", "failed save keeps the typed key");
assert.equal($("#settings-save").disabled, false);

await $("#settings-form").dispatch("submit");
await settle();
assert.equal(calls.configPosts.at(-1).api_key, "new-key");
assert.equal($("#api-key").value, "");
assert.equal($("#settings-feedback").dataset.tone, "success");

// 未修改 Key 的保存不携带 api_key 字段
$("#model").value = "direct-model-2";
$("#model").dispatch("input");
await $("#settings-form").dispatch("submit");
await settle();
assert.equal(Object.hasOwn(calls.configPosts.at(-1), "api_key"), false);
assert.equal(calls.configPosts.at(-1).model, "direct-model-2");

// 直连保存不会返回 AstrBot 目录，切回时应仍能选择另一供应商。
$("#api-key").value = "unsaved-direct-only";
$("#api-key").dispatch("input");
astrbotMode.checked = true;
$('input[value="openai_compatible"]').checked = false;
astrbotMode.dispatch("change");
await settle();
assert.equal($("#provider").disabled, false);
assert.ok($("#provider").children.some((item) => item.value === "provider-b"));
$("#provider").value = "provider-b";
$("#provider").dispatch("change");
await settle();
assert.equal(calls.models.at(-1), "provider-b");
changeLocale("en-US");
assert.equal($("#provider").value, "provider-b");
assert.equal($("#provider").children[0].textContent, "Follow the triggering conversation");
assert.equal($("#timeout-pill").textContent, "Timeout 15 s");
assert.equal($("#settings-feedback").textContent, "Unsaved changes");
assert.equal($("#api-key").value, "unsaved-direct-only");
changeLocale("zh-CN");
await $("#settings-form").dispatch("submit");
await settle();
assert.equal(calls.configPosts.at(-1).provider_id, "provider-b");
assert.equal(Object.hasOwn(calls.configPosts.at(-1), "api_key"), false);
assert.equal($("#api-key-state").dataset.state, "saved");
astrbotMode.checked = false;
$('input[value="openai_compatible"]').checked = true;
$('input[value="openai_compatible"]').dispatch("change");
await $("#settings-form").dispatch("submit");
await settle();

// 直连模式缺少必填项时不发请求
const postsBefore = calls.configPosts.length;
$("#api-base").value = "";
$("#api-base").dispatch("input");
await $("#settings-form").dispatch("submit");
await settle();
assert.equal(calls.configPosts.length, postsBefore);
assert.equal($("#settings-feedback").dataset.tone, "error");
$("#settings-reset").click();
await settle();

// 宿主禁用原生 confirm，取消时不发送清除请求。
$("#api-key-clear").click();
assert.equal($("#confirmation").open, true);
assert.match($("#confirm-message").textContent, /API Key/);
$("#confirm-cancel").click();
assert.equal($("#confirmation").open, false);
assert.equal(calls.configPosts.length, postsBefore);
$("#api-key-clear").click();
$("#confirm-action").click();
await settle();
assert.equal(calls.configPosts.at(-1).api_key, "");
assert.equal($("#api-key-state").dataset.state, "empty");
assert.equal($("#api-key-clear").hidden, true);

// ---------- 生成测试：成功与失败气泡 ----------

$("#tab-tests").click();
const [interruptCard, muteCard] = root.querySelectorAll(".test");
interruptCard.querySelector(".test-run").click();
contextChanged({ isDark: true });
assert.equal(interruptCard.querySelector(".test-run").textContent, "生成中…");
changeLocale("en-US");
assert.equal(interruptCard.querySelector(".test-run").textContent, "Generating…");
changeLocale("zh-CN");
muteCard.querySelector(".test-run").click();
await settle();
assert.deepEqual(calls.tests, ["interrupt", "mute"]);
const interruptMessage = interruptCard.querySelector(".message");
assert.ok(interruptMessage && !interruptMessage.classList.contains("is-error"));
assert.equal(interruptCard.querySelector(".message-bubble").textContent, "interrupt reply");
assert.match(interruptCard.querySelector(".message-meta").textContent, /42 ms/);
assert.ok(muteCard.querySelector(".message").classList.contains("is-error"));
assert.match(muteCard.querySelector(".message-bubble").textContent, /LLM 调用超时/);
assert.equal(interruptCard.querySelector(".test-run").textContent, "重新生成");

// ---------- 调用记录：汇总、展开、翻页、清空 ----------

$("#tab-history").click();
await settle();
assert.equal(calls.history.at(-1).window, "24h");
assert.equal(calls.history.at(-1).page_size, 20);
assert.equal($("#sum-total").textContent, "2");
assert.equal($("#bar-success").style.width, "50%");
const [firstRow, firstDetail, secondRow, secondDetail] = $("#history-rows").children;
assert.equal(firstRow.children[1].textContent, "智能打断");
assert.equal(secondRow.children[3].textContent, "失败：超时");
assert.equal(secondRow.children[4].textContent, "OpenAI 兼容直连 / 默认模型");
assert.equal(secondRow.children[5].textContent, "—");

const firstToggle = firstRow.querySelector("button");
const secondToggle = secondRow.querySelector("button");
assert.match(firstToggle.getAttribute("aria-label"), /智能打断/);
assert.match(secondToggle.getAttribute("aria-label"), /智能顶替禁言提示/);
assert.equal(firstToggle.getAttribute("aria-controls"), firstDetail.id);
firstToggle.click();
assert.equal(firstToggle.getAttribute("aria-expanded"), "true");
assert.equal(firstDetail.hidden, false);
assert.match(firstDetail.textContent, /今晚吃什么/);
assert.match(firstDetail.textContent, /3 人/);
secondToggle.click();
assert.equal(firstToggle.getAttribute("aria-expanded"), "false");
assert.equal(firstDetail.hidden, true);
assert.equal(secondDetail.hidden, false);
assert.match(secondDetail.textContent, /60 秒/);
secondRow.click();
assert.equal(secondToggle.getAttribute("aria-expanded"), "false");
assert.equal(secondDetail.hidden, true);

firstToggle.focus();
firstToggle.click();
changeLocale("en-US");
assert.equal(interruptCard.querySelector(".test-run").textContent, "Generate again");
assert.equal(interruptCard.querySelector(".message-name").textContent, "Bot");
assert.equal(interruptCard.querySelector(".message-bubble").textContent, "interrupt reply");
const englishRows = $("#history-rows").children;
assert.equal(englishRows[0].children[1].textContent, "Smart interrupt");
assert.equal(englishRows[2].children[3].textContent, "Failed: Timed out");
assert.equal(englishRows[1].hidden, false);
assert.match(englishRows[0].querySelector("button").getAttribute("aria-label"), /Smart interrupt/);
assert.equal(document.activeElement, englishRows[0].querySelector("button"));
assert.match(englishRows[1].textContent, /Members repeating/);
assert.equal(calls.history.length, 1, "translation does not reload records");
changeLocale("zh-CN");

$('.segment[data-window="7d"]').click();
await settle();
assert.equal(calls.history.at(-1).window, "7d");
assert.equal($('.segment[data-window="7d"]').getAttribute("aria-pressed"), "true");

$("#history-kind").value = "proxy_mute";
$("#history-kind").dispatch("change");
await settle();
assert.equal(calls.history.at(-1).kind, "proxy_mute");

let resumeHistory;
holdHistory = new Promise(resolve => { resumeHistory = resolve; });
$("#history-next").click();
changeLocale("en-US");
$("#history-refresh").click();
$("#tab-history").click();
assert.equal(calls.history.at(-1).page, 2);
resumeHistory();
holdHistory = null;
await settle();
assert.equal($("#history-page").textContent, "Page 2 of 2");
changeLocale("zh-CN");

$("#history-clear").click();
assert.match($("#confirm-message").textContent, /所有时间范围/);
$("#confirm-cancel").click();
assert.equal(calls.clears, 0);
$("#history-clear").click();
$("#confirm-action").click();
await settle();
assert.equal(calls.clears, 1);
assert.equal(calls.history.at(-1).page, 1);
assert.equal($("#history-rows").children.length, 0);
assert.equal($("#history-empty").hidden, false);
assert.equal($("#history-feedback").textContent, "已清空 2 条记录。");
assert.equal($("#history-prev").disabled, true);
assert.equal($("#history-next").disabled, true);

console.log("console page test passed");
