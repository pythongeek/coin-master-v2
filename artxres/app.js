"use strict";

const byId = (id) => document.getElementById(id);
const labels = {active: "已激活", inactive: "未激活", query_error: "查询失败", pending: "待查询"};
// Stat cards shown above the list. query_error keeps its label for row badges
// but has no card; unauthorized mirrors the "active_unauthorized" filter.
const statKeys = ["active", "inactive", "unauthorized", "pending"];
const countFormat = new Intl.NumberFormat("zh-CN");
const importKeyLimit = 13000;
const secp256k1OrderHex = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", hourCycle: "h23",
});
let session = null;
let currentPage = 1;
let pageCount = 1;
let latestList = 0;
let searchTimer;
let toastTimer;
let pendingKeyCopy = null;
let blocked = false;
let loggingOut = false;
let creatingSession = null;
let balanceRequest = null;
let keyGroupsRequest = null;
let editingKeyGroupId = null;
let batchTimer;
let lastBatch = null;
let patrolEnabled = null;
let batchRevision = 0;
let batchPosting = false;
let batchNeedsRefresh = false;
let deleteTarget = null;
let importDraft = null;
let importPoll = 0;
let importTimer;
let importJobs = null;
const pendingImportSlot = "tron.mainnet.unconfirmedImport";
const activeChecks = new Map();
let latestManualCheck = 0;
const pendingSlot = "tron.mainnet.pendingWalletRequest";
const pendingBatchSlot = "tron.mainnet.pendingBatchRequest";
const patrolRequestSlot = "tron.mainnet.pendingPatrolRequest";
const batchSyncSlot = "tron.mainnet.batchChanged";
const batchScopes = {pending: "待查询地址", all: "所有地址"};
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function pendingRequest() {
  const id = window.sessionStorage.getItem(pendingSlot);
  return id && uuidV4.test(id) ? id : null;
}

function pendingBatchRequest() {
  const raw = window.sessionStorage.getItem(pendingBatchSlot);
  if (!raw) return null;
  // Earlier versions only queried all wallets and stored just the request ID.
  if (uuidV4.test(raw)) return {request_id: raw, scope: "all"};
  let request;
  try { request = JSON.parse(raw); } catch { return null; }
  if (!request || !uuidV4.test(request.request_id) || !Object.hasOwn(batchScopes, request.scope)) return null;
  return {request_id: request.request_id, scope: request.scope};
}

function restoreCreateControl() {
  const button = byId("create-wallet");
  try {
    const pending = pendingRequest();
    setBusy(button, false, pending ? "重试生成" : "生成钱包");
    if (pending) message(byId("wallet-message"), "上次生成结果尚未确认。点击「重试生成」可恢复同一请求。", true);
  } catch {
    setBusy(button, true, "生成钱包");
    message(byId("wallet-message"), "当前标签页无法保存请求编号，请启用会话存储后重新加载。", true);
  }
}

function message(element, text, isError = false) {
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle("error", isError);
}

function setBusy(button, busy, text) {
  button.disabled = busy;
  button.textContent = text;
}

function show(view) {
  for (const id of ["loading", "signin", "dashboard", "locked"]) byId(id).hidden = id !== view;
  byId("account").hidden = view !== "dashboard";
}

function cancelKeyCopy() {
  if (!pendingKeyCopy) return;
  pendingKeyCopy.controller.abort();
  setBusy(pendingKeyCopy.button, false, "复制");
  pendingKeyCopy = null;
}

function showLogin(notice = "") {
  clearPublicBalance();
  byId("balance-form").reset();
  cancelKeyCopy();
  closeDeleteDialog();
  closeImportDialog();
  closeKeyGroups();
  session = null;
  ++importPoll;
  clearTimeout(importTimer);
  importJobs = null;
  byId("import-progress").hidden = true;
  byId("import-jobs").replaceChildren();
  message(byId("import-jobs-message"), "");
  latestList++;
  clearTimeout(searchTimer);
  clearTimeout(toastTimer);
  clearTimeout(batchTimer);
  lastBatch = null;
  patrolEnabled = null;
  ++batchRevision;
  batchPosting = false;
  batchNeedsRefresh = false;
  byId("patrol-status").textContent = "正在读取巡查状态…";
  setBusy(byId("batch-enable"), true, "启用自动巡查");
  setBusy(byId("batch-stop"), true, "停止查询");
  message(byId("batch-message"), "");
  setBusy(byId("batch-check"), true, "批量查询");
  byId("batch-scope").disabled = true;
  byId("batch-scope").value = "pending";
  message(byId("toast"), "");
  byId("rows").replaceChildren();
  byId("account-name").textContent = "";
  byId("filters").reset();
  message(byId("wallet-message"), "");
  activeChecks.clear();
  message(byId("row-check-result"), "");
  byId("login-form").reset();
  message(byId("login-error"), notice);
  show(blocked ? "locked" : "signin");
}

async function api(path, options = {}) {
  const owner = session;
  const config = {method: options.method || "GET", credentials: "same-origin",
    cache: "no-store", signal: options.signal};
  if (blocked) throw new Error("当前 IP 已被封禁");
  if (config.method === "POST") {
    config.headers = {"Content-Type": "application/json"};
    if (options.respondAsync) config.headers.Prefer = "respond-async";
    if (session && session.csrf) config.headers["X-CSRF-Token"] = session.csrf;
    config.body = JSON.stringify(options.body || {});
  }
  let response;
  try {
    response = await fetch(path, config);
  } catch (error) {
    if (options.signal && options.signal.aborted) throw error;
    throw new Error("无法连接到控制台，请检查网络后重试。");
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("控制台响应异常，请重试。");
  }
  if (!response.ok || data.error) {
    if (response.status === 403 && data.blocked === true) {
      blocked = true;
      showLogin();
    } else if (response.status === 401 && owner && session === owner) {
      showLogin("登录已过期，请重新登录。");
    }
    const error = new Error(data.error || "请求失败，请重试。");
    error.status = response.status;
    throw error;
  }
  if (blocked) throw new Error("当前 IP 已被封禁");
  return data;
}

async function enter(data) {
  if (blocked) return;
  session = data;
  clearPublicBalance();
  byId("balance-form").reset();
  byId("batch-scope").value = "pending";
  byId("account-name").textContent = data.username || "";
  byId("filters").reset();
  message(byId("wallet-message"), "");
  message(byId("row-check-result"), "");
  restoreCreateControl();
  for (const key of ["total", ...statKeys]) byId("count-" + key).textContent = "—";
  show("dashboard");
  if (window.location.hash === "#batch-controls") byId("batch-controls").scrollIntoView({block: "nearest"});
  await Promise.all([loadList(1), updateBatch(), refreshImportJobs()]);
}

function pendingPatrolRequest() {
  const raw = window.sessionStorage.getItem(patrolRequestSlot);
  if (!raw) return null;
  let request;
  try { request = JSON.parse(raw); } catch { return null; }
  if (!request || !uuidV4.test(request.request_id) || !["enable", "stop"].includes(request.action)) return null;
  return request;
}

function batchActive(batch) {
  return batch?.state === "running" || batch?.state === "waiting";
}

function showBatchControls(pending, control) {
  const active = batchActive(lastBatch);
  const finishing = lastBatch?.finishing === true;
  const disabled = batchPosting || patrolEnabled === null;
  const scope = byId("batch-scope");
  if (active) scope.value = lastBatch.scope;
  else if (pending) scope.value = pending.scope;
  scope.disabled = Boolean(disabled || active || finishing || pending || control);
  setBusy(byId("batch-check"), Boolean(disabled || active || finishing || control), pending && !active ? "恢复批量查询" : "批量查询");
  setBusy(byId("batch-enable"), Boolean(disabled || patrolEnabled || control?.action === "stop"),
    control?.action === "enable" ? "重试启用自动巡查" : "启用自动巡查");
  setBusy(byId("batch-stop"), Boolean(batchPosting || (patrolEnabled === false && !active && !pending && !control)),
    control?.action === "stop" ? "重试停止查询" : "停止查询");
}

function batchDescription(batch) {
  if (!batch) return "";
  const labels = {running: "正在查询", waiting: "等待重试", completed: "批量查询完成", stopped: "查询已停止"};
  let text = labels[batch.state] + " · " + batchScopes[batch.scope] + " · " + countFormat.format(batch.checked) + " / " +
    countFormat.format(batch.total) + " 个钱包，失败 " + countFormat.format(batch.failed) + " 个。";
  if (batch.state === "waiting") {
    if (batch.reason) text += " " + batch.reason;
    const retry = Date.parse(batch.retry_at);
    if (Number.isFinite(retry)) text += " 预计 " + dateFormat.format(retry) + " 继续。";
  }
  if (batch.finishing) text += " 最后一笔已发出的查询正在收尾。";
  return text;
}

function scheduleBatchPoll(delay) {
  clearTimeout(batchTimer);
  if (!document.hidden && session) batchTimer = setTimeout(updateBatch, delay);
}

function notifyBatchTabs(action, id) {
  try { window.localStorage.setItem(batchSyncSlot, JSON.stringify({action, id})); } catch {}
}

window.addEventListener("storage", (event) => {
  if (event.key !== batchSyncSlot || !event.newValue || !session) return;
  try {
    const {action} = JSON.parse(event.newValue);
    if (action === "stop") {
      window.sessionStorage.removeItem(pendingBatchSlot);
      if (pendingPatrolRequest()?.action === "enable") window.sessionStorage.removeItem(patrolRequestSlot);
    }
  } catch {}
  if (!document.hidden) updateBatch();
});
window.addEventListener("online", () => { if (!document.hidden) updateBatch(); });

async function updateBatch(action = "status") {
  const owner = session;
  if (!owner || blocked || loggingOut) return;
  if (batchPosting) {
    if (action === "status") batchNeedsRefresh = true;
    return;
  }
  const change = action !== "status";
  const revision = ++batchRevision;
  const previous = lastBatch;
  const scope = byId("batch-scope");
  let pending = null, control = null, request = null;
  let refreshWallets = false;
  clearTimeout(batchTimer);
  batchPosting = change;
  const timeout = new AbortController();
  const deadline = setTimeout(() => timeout.abort(), 15000);
  try {
    try {
      pending = pendingBatchRequest();
      control = pendingPatrolRequest();
      if (action === "manual") {
        if (control) throw new Error();
        if (!pending) {
          pending = {request_id: window.crypto.randomUUID(), scope: scope.value};
          window.sessionStorage.setItem(pendingBatchSlot, JSON.stringify(pending));
        }
        request = pending;
      } else if (action === "enable" || action === "stop") {
        if (control?.action !== action) {
          control = {action, request_id: window.crypto.randomUUID()};
          window.sessionStorage.setItem(patrolRequestSlot, JSON.stringify(control));
        }
        if (action === "stop") {
          window.sessionStorage.removeItem(pendingBatchSlot);
          pending = null;
        }
        request = control;
      }
    } catch {
      if (change) throw new Error("操作未提交，请确认浏览器会话存储可用。");
    }
    showBatchControls(pending, control);
    const path = action === "enable" || action === "stop" ? "/api/batch/control" : "/api/batch";
    const options = {signal: timeout.signal};
    if (change) Object.assign(options, {method: "POST", body: request});
    const {ok, batch, patrol_enabled: enabled} = await api(path, options);
    if (owner !== session || revision !== batchRevision) return;
    if (ok !== true || typeof enabled !== "boolean" || (action === "manual" && !batch) ||
        (batch !== null && (!batch || !Object.hasOwn(batchScopes, batch.scope) ||
         !["running", "waiting", "completed", "stopped"].includes(batch.state) ||
         (batch.finishing !== undefined && (typeof batch.finishing !== "boolean" || batch.finishing && batch.state !== "stopped")) ||
         !Number.isSafeInteger(batch.total) || !Number.isSafeInteger(batch.checked) ||
         !Number.isSafeInteger(batch.failed) || batch.failed < 0 ||
         batch.failed > batch.checked || batch.checked > batch.total))) {
      throw new Error("批量查询状态响应异常。");
    }
    const active = batchActive(batch);
    if (pending && (action === "manual" || batch?.id === pending.request_id)) {
      window.sessionStorage.removeItem(pendingBatchSlot);
      pending = null;
    }
    if (control && (change || (control.action === "enable" ? enabled : !enabled && !active))) {
      window.sessionStorage.removeItem(patrolRequestSlot);
      control = null;
    }
    if (change) notifyBatchTabs(action, request.request_id);
    // A replayed manual request may acknowledge an older batch than the current one.
    if (action === "manual") batchNeedsRefresh = true;
    if (batchActive(previous) && !active && !pending) scope.value = "pending";
    const known = patrolEnabled !== null;
    lastBatch = batch;
    patrolEnabled = enabled;
    byId("patrol-status").textContent = enabled ?
      (active ? "自动巡查中" : "自动巡查中 · 等待待查询钱包") : "自动巡查已关闭";
    let summary = batchDescription(batch);
    if (pending && !active) summary += " 上次提交的范围是「" + batchScopes[pending.scope] + "」，可恢复批量查询。";
    if (control) summary += control.action === "stop" ? " 上次停止操作尚未确认，可重试停止。" : " 上次启用操作尚未确认，可重试启用。";
    message(byId("batch-message"), summary.trim());
    refreshWallets = Boolean(known && batch && ((batchActive(previous) || previous?.finishing) && previous.id !== batch.id ||
      !active && (previous?.id !== batch.id || previous?.state !== batch.state || previous?.checked !== batch.checked)));
    if (active || enabled || batch?.finishing) {
      let delay = active || batch?.finishing ? 2000 : 6000;
      if (batch?.state === "waiting") {
        const remaining = Date.parse(batch.retry_at) - Date.now();
        if (Number.isFinite(remaining)) delay = Math.min(30000, Math.max(delay, remaining));
      }
      scheduleBatchPoll(delay);
    }
  } catch (error) {
    if (owner !== session || revision !== batchRevision) return;
    const detail = timeout.signal.aborted ? "连接超时。" : error.message;
    byId("patrol-status").textContent = "等待重新连接";
    let summary = detail + " 正在重新读取查询状态。";
    if (request) summary += " 上次提交结果尚未确认。";
    message(byId("batch-message"), summary, true);
    scheduleBatchPoll(5000);
  } finally {
    clearTimeout(deadline);
    if (revision === batchRevision && owner === session) {
      batchPosting = false;
      showBatchControls(pending, control);
      if (batchNeedsRefresh) {
        batchNeedsRefresh = false;
        if (!document.hidden) scheduleBatchPoll(0);
      }
    }
  }
  if (refreshWallets) await loadList(currentPage);
}

for (const [id, action] of [["batch-check", "manual"], ["batch-enable", "enable"], ["batch-stop", "stop"]]) {
  byId(id).addEventListener("click", () => {
    if (!byId(id).disabled) updateBatch(action);
  });
}

async function init() {
  if (blocked) {
    show("locked");
    return;
  }
  show("loading");
  byId("retry").hidden = true;
  message(byId("loading-status"), "正在载入控制台…");
  try {
    const data = await api("/api/session");
    if (data.authenticated) await enter(data);
    else showLogin();
  } catch (error) {
    if (blocked) return;
    message(byId("loading-status"), error.message, true);
    byId("retry").hidden = false;
  }
}

byId("retry").addEventListener("click", init);
byId("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("login-button");
  setBusy(button, true, "登录中…");
  message(byId("login-error"), "");
  try {
    const data = await api("/api/login", {
      method: "POST", body: {username: byId("username").value, password: byId("password").value},
    });
    byId("password").value = "";
    await enter(data);
  } catch (error) {
    message(byId("login-error"), error.message, true);
  } finally {
    setBusy(button, false, "登录");
  }
});

function notify(text) {
  if (blocked) return;
  clearTimeout(toastTimer);
  message(byId("toast"), text);
  toastTimer = setTimeout(() => message(byId("toast"), ""), 2500);
}

byId("logout").addEventListener("click", async () => {
  const button = byId("logout");
  loggingOut = true;
  clearPublicBalance();
  cancelKeyCopy();
  closeKeyGroups();
  button.disabled = true;
  try {
    await api("/api/logout", {method: "POST"});
    showLogin();
    if (!blocked) byId("username").focus();
  } catch (error) {
    if (session) notify(error.message);
  } finally {
    loggingOut = false;
    button.disabled = false;
  }
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function copyAddress(address, button) {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(address);
      notify("地址已复制");
      return;
    } catch {
      // Some browsers only permit the selection-based clipboard API.
    }
  }
  const input = element("textarea", "copy-buffer");
  input.value = address;
  input.readOnly = true;
  document.body.append(input);
  try {
    input.select();
    notify(document.execCommand("copy") ? "地址已复制" : "请选中地址并手动复制");
  } catch {
    notify("请选中地址并手动复制");
  } finally {
    input.remove();
    button.focus();
  }
}

async function writePrivateKey(text, signal) {
  const clipboard = window.isSecureContext ? navigator.clipboard : null;
  if (clipboard?.write && typeof ClipboardItem === "function") {
    // Register the user gesture now. Safari requires this before the request resolves.
    const blob = text.then(key => new Blob([key], {type: "text/plain"}));
    try {
      const item = new ClipboardItem({"text/plain": blob});
      await Promise.all([blob, clipboard.write([item])]);
      return;
    } catch {
      await blob;
    }
  }
  const key = await text;
  if (signal.aborted) return;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(key);
      return;
    } catch {
      if (signal.aborted) return;
    }
  }
  let copied = false;
  function onCopy(event) {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", key);
    event.preventDefault();
    copied = true;
  }
  document.addEventListener("copy", onCopy);
  try {
    if (!document.execCommand?.("copy") || !copied) throw new Error("无法复制私钥，请允许浏览器访问剪贴板后重试。");
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

async function copyPrivateKey(address, button) {
  const owner = session;
  if (!owner || loggingOut || blocked || document.hidden || !button.isConnected || button.disabled) return;
  cancelKeyCopy();
  const controller = new AbortController();
  const request = {controller, button};
  pendingKeyCopy = request;
  setBusy(button, true, "复制中…");
  try {
    const text = api("/api/private-key", {method: "POST", body: {address}, signal: controller.signal})
      .then(result => {
        if (controller.signal.aborted || session !== owner || document.hidden || !button.isConnected) {
          throw new DOMException("复制已取消", "AbortError");
        }
        if (result.address !== address || typeof result.private_key !== "string" ||
            !/^[0-9a-f]{64}$/i.test(result.private_key)) throw new Error("私钥响应异常");
        return result.private_key;
      });
    await writePrivateKey(text, controller.signal);
    if (pendingKeyCopy === request) notify("私钥已复制");
  } catch (error) {
    if (pendingKeyCopy === request && error.name !== "AbortError") notify(error.message);
  } finally {
    if (pendingKeyCopy === request) {
      pendingKeyCopy = null;
      setBusy(button, false, "复制");
    }
  }
}

function privateKeyCell(record) {
  const cell = element("td", "private-cell");
  cell.append(element("span", "mobile-key-label", "私钥"));
  if (record.has_private_key !== true) {
    cell.append(element("span", "key-absent", "未登记"));
    return cell;
  }
  const controls = element("div", "key-actions");
  const mask = element("span", "key-mask", "••••••••");
  mask.setAttribute("aria-label", "私钥已隐藏");
  const copy = element("button", "key-action", "复制");
  copy.type = "button";
  copy.setAttribute("aria-label", "复制私钥");
  copy.addEventListener("click", () => copyPrivateKey(record.address, copy));
  controls.append(mask, copy);
  cell.append(controls);
  return cell;
}

function hideSecrets() {
  cancelKeyCopy();
  closeImportDialog();
  closeKeyGroups();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hideSecrets();
    clearTimeout(importTimer);
    clearTimeout(batchTimer);
  } else if (session) {
    refreshImportJobs();
    updateBatch();
  }
});
window.addEventListener("pagehide", hideSecrets);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    showLogin();
    init();
  }
});

function localTime(timestamp, description) {
  if (!timestamp) return null;
  const when = new Date(timestamp);
  if (!Number.isFinite(when.valueOf())) return null;
  const time = element("time", "", dateFormat.format(when));
  time.dateTime = timestamp;
  time.title = description + "（浏览器本地时间）";
  return time;
}

function formatBalanceUnits(raw) {
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) return null;
  const digits = raw.replace(/^0+/, "").padStart(7, "0");
  const whole = digits.slice(0, -6);
  const fraction = digits.slice(-6).replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

function clearPublicBalance() {
  balanceRequest?.abort();
  balanceRequest = null;
  byId("balance-result").hidden = true;
  byId("balance-trx").textContent = "";
  byId("balance-usdt").textContent = "";
  message(byId("balance-message"), "");
  setBusy(byId("balance-submit"), false, "查询余额");
  setBusy(byId("public-wallet-check"), false, "查询激活状态");
}

byId("balance-address").addEventListener("input", clearPublicBalance);
byId("balance-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const owner = session;
  if (!owner || loggingOut || blocked || balanceRequest) return;
  clearPublicBalance();
  const address = byId("balance-address").value.trim();
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
    message(byId("balance-message"), "请输入一个 T 开头的 34 位 TRON 公开地址。", true);
    return;
  }
  const request = new AbortController();
  balanceRequest = request;
  const checkStatus = event.submitter === byId("public-wallet-check");
  const button = checkStatus ? byId("public-wallet-check") : byId("balance-submit");
  const idleLabel = button.textContent;
  const otherButton = checkStatus ? byId("balance-submit") : byId("public-wallet-check");
  otherButton.disabled = true;
  setBusy(button, true, "查询中…");
  message(byId("balance-message"), checkStatus ? "正在查询激活状态…" : "正在读取主网余额…");
  try {
    const path = checkStatus ? "/api/public-wallet-check" : "/api/public-balance";
    const data = await api(path, {method: "POST", body: {address}, signal: request.signal});
    if (balanceRequest !== request || session !== owner || loggingOut || blocked) return;
    if (checkStatus) {
      reportCheck(data, address, byId("balance-message"));
      return;
    }
    const trx = formatBalanceUnits(data.trx_sun);
    const usdt = formatBalanceUnits(data.usdt_micro);
    if (data.ok !== true || data.address !== address || trx === null || usdt === null) {
      throw new Error("余额查询响应异常，请重试。");
    }
    byId("balance-trx").textContent = trx;
    byId("balance-usdt").textContent = usdt;
    message(byId("balance-message"), "");
    byId("balance-result").hidden = false;
  } catch (error) {
    if (balanceRequest === request && session === owner && !loggingOut && !blocked) {
      message(byId("balance-message"), error.message, true);
    }
  } finally {
    if (balanceRequest === request) {
      balanceRequest = null;
      setBusy(button, false, idleLabel);
      otherButton.disabled = false;
    }
  }
});

function patrolBalanceCell(symbol, units, record) {
  const cell = element("td", "patrol-balance");
  const label = element("span", "mobile-balance-label", symbol + " 余额");
  const amount = formatBalanceUnits(units);
  let text = amount ?? "—";
  if (amount === null) {
    if (symbol === "USDT" && units === null && record.balance_at) {
      text = "未查询";
    } else if (!record.balance_error) {
      text = units == null ? "未巡查" : "余额格式异常";
    }
  }
  cell.append(label, element("span", amount === null ? "balance-muted" : "balance-amount", text));
  return cell;
}

function ownerDot(value) {
  const dot = element("span", "dot " + (value ? "owner-yes" : "owner-no"));
  dot.title = value ? "授权为是，存在其他 Owner 地址" : "授权为否，唯一 Owner 是钱包自身";
  dot.setAttribute("role", "img");
  dot.setAttribute("aria-label", dot.title);
  return dot;
}

function ownerCell(value) {
  const cell = element("td", "owner-cell");
  if ([true, false, 1, 0].includes(value)) {
    cell.append(element("span", "mobile-key-label", "授权"), ownerDot(value));
  } else {
    cell.setAttribute("aria-label", "授权尚未确认");
  }
  return cell;
}

function recordRow(record) {
  const tr = element("tr");
  const addressCell = element("td");
  const wrap = element("div", "address-cell");
  const address = element("span", "address", record.address);
  const copy = element("button", "copy");
  copy.type = "button";
  copy.title = "复制地址";
  copy.setAttribute("aria-label", "复制地址 " + record.address);
  copy.append(element("i"));
  copy.addEventListener("click", () => copyAddress(record.address, copy));
  wrap.append(address, copy);
  addressCell.append(wrap);

  const statusCell = element("td");
  const state = Object.prototype.hasOwnProperty.call(labels, record.last_result) ? record.last_result : "";
  statusCell.append(element("span", "badge " + state, labels[state] || "未知状态"));
  if (state === "query_error") {
    if (record.last_known_status && labels[record.last_known_status]) {
      statusCell.append(element("div", "previous", "上次确认 · " + labels[record.last_known_status]));
    }
    if (record.last_error) {
      const details = element("details");
      details.append(element("summary", "", "错误详情"), element("p", "", record.last_error));
      statusCell.append(details);
    }
  }

  if (record.balance_error) {
    const details = element("details");
    details.append(element("summary", "", "巡查余额未更新"), element("p", "", record.balance_error));
    statusCell.append(details);
  }

  const timeCell = element("td", "date");
  const lastCheck = localTime(record.last_attempt_at, "激活状态查询时间");
  if (lastCheck) timeCell.append(lastCheck);
  else timeCell.textContent = "—";
  const actionCell = element("td", "action-cell");
  const actions = element("div", "row-actions");
  {
    const check = element("button", "secondary row-check", "查询激活状态");
    check.type = "button";
    if (activeChecks.has(record.address)) setBusy(check, true, "查询中…");
    check.addEventListener("click", () => manualCheck(record.address, check));
    actions.append(check);
  }
  const remove = element("button", "secondary row-delete", "删除");
  remove.type = "button";
  remove.setAttribute("aria-haspopup", "dialog");
  remove.addEventListener("click", () => openDeleteDialog(record.address));
  actions.append(remove);
  actionCell.append(actions);
  tr.append(addressCell, privateKeyCell(record), statusCell, timeCell,
    patrolBalanceCell("TRX", record.trx_sun, record),
    patrolBalanceCell("USDT", record.usdt_micro, record), ownerCell(record.owner_authorized), actionCell);
  return tr;
}

function clearKeyGroupForm() {
  editingKeyGroupId = null;
  byId("key-group-form").reset();
  byId("key-group-form").hidden = true;
  byId("key-group-add").hidden = false;
}

function closeKeyGroups() {
  keyGroupsRequest?.abort();
  keyGroupsRequest = null;
  clearKeyGroupForm();
  byId("key-groups-list").replaceChildren();
  message(byId("key-groups-message"), "");
  const dialog = byId("key-groups-dialog");
  if (dialog.open) dialog.close();
}

function editKeyGroup(group) {
  clearKeyGroupForm();
  editingKeyGroupId = group?.id ?? null;
  byId("key-group-name-field").hidden = Boolean(group);
  byId("key-group-name").disabled = Boolean(group);
  byId("key-group-form-title").textContent = group ? "替换「" + group.name + "」的全部 Key" : "添加分组";
  byId("key-group-save").textContent = group ? "确认替换" : "添加";
  byId("key-group-form").hidden = false;
  byId("key-group-add").hidden = true;
  message(byId("key-groups-message"), "");
  byId(group ? "key-group-keys" : "key-group-name").focus();
}

function keyGroupRow(group) {
  const row = element("li", "key-group-row");
  const info = element("div", "key-group-info");
  const usage = [countFormat.format(group.key_count) + " 个 Key"];
  if (Number.isInteger(group.used) && Number.isInteger(group.limit)) {
    usage.push("近 24 小时 " + countFormat.format(group.used) + " / " + countFormat.format(group.limit) + " 次");
  }
  if (group.current) usage.push("当前使用");
  info.append(element("strong", "key-group-name", group.name), element("div", "key-group-meta", usage.join(" · ")));
  const actions = element("div", "key-group-actions");
  const toggle = element("button", "secondary", group.enabled ? "可用" : "停用");
  toggle.type = "button";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", String(Boolean(group.enabled)));
  toggle.setAttribute("aria-label", group.name + "可用");
  toggle.addEventListener("click", () => requestKeyGroups({op: "enable", id: group.id, enabled: !group.enabled}));
  const replace = element("button", "secondary", "替换 Key");
  replace.type = "button";
  replace.setAttribute("aria-label", "替换「" + group.name + "」的全部 Key");
  replace.addEventListener("click", () => editKeyGroup(group));
  actions.append(toggle, replace);
  row.append(info, actions);
  return row;
}

async function requestKeyGroups(body) {
  if (!session || loggingOut || blocked || keyGroupsRequest || !byId("key-groups-dialog").open) return;
  const request = new AbortController();
  keyGroupsRequest = request;
  byId("key-groups-controls").disabled = true;
  message(byId("key-groups-message"), body ? "正在保存…" : "正在读取分组…");
  try {
    const data = await api("/api/query-key-groups", {method: body ? "POST" : "GET", body, signal: request.signal});
    if (request.signal.aborted) return;
    if (data.ok !== true || !Array.isArray(data.groups)) throw new Error();
    byId("key-groups-list").replaceChildren(...(data.groups.length
      ? data.groups.map(keyGroupRow) : [element("li", "key-group-meta", "暂无分组")]));
    if (body?.op === "replace" || body?.op === "add") clearKeyGroupForm();
    message(byId("key-groups-message"), body ? "分组已更新。" : "");
  } catch (error) {
    if (!request.signal.aborted) {
      const notice = error.status === 400 || error.status === 409
        ? "分组设置未保存，请检查分组名称和 Key 是否符合要求或重复。"
        : "未能确认分组状态，请关闭后重新打开查看。";
      message(byId("key-groups-message"), notice, true);
    }
  } finally {
    if (keyGroupsRequest === request) {
      keyGroupsRequest = null;
      byId("key-groups-controls").disabled = false;
    }
  }
}

byId("key-groups-open").addEventListener("click", () => {
  if (!session || loggingOut || blocked) return;
  cancelKeyCopy();
  byId("key-groups-dialog").showModal();
  requestKeyGroups();
});
byId("key-groups-close").addEventListener("click", closeKeyGroups);
byId("key-groups-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  closeKeyGroups();
});
byId("key-group-add").addEventListener("click", () => editKeyGroup(null));
byId("key-group-cancel").addEventListener("click", clearKeyGroupForm);
byId("key-group-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const field = byId("key-group-keys");
  const keys = field.value.split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
  field.value = "";
  const name = byId("key-group-name").value.trim();
  if (!keys.length || (editingKeyGroupId === null && !name)) {
    message(byId("key-groups-message"), "请填写分组名称并输入每行一个的 API Key。", true);
    return;
  }
  requestKeyGroups(editingKeyGroupId === null
    ? {op: "add", name, keys} : {op: "replace", id: editingKeyGroupId, keys});
});

function storedImportRequest() {
  try {
    const id = window.sessionStorage.getItem(pendingImportSlot);
    return uuidV4.test(id) ? id : null;
  } catch { return null; }
}

function rememberImportRequest(id, accepted = false) {
  try {
    if (!accepted) window.sessionStorage.setItem(pendingImportSlot, id);
    else if (storedImportRequest() === id) window.sessionStorage.removeItem(pendingImportSlot);
  } catch { /* Server-side history also survives a reload. */ }
}

const importStates = {queued: "排队中", processing: "正在计算", completed: "已入库", failed: "导入失败"};

function validImportJob(job) {
  if (!job || !uuidV4.test(job.id) || !Object.hasOwn(importStates, job.state) ||
      !Number.isInteger(job.total) || job.total < 1 || job.total > importKeyLimit ||
      !Number.isInteger(job.processed) || job.processed < 0 || job.processed > job.total) return false;
  if (job.state !== "completed") return job.added === null && job.duplicates === null;
  return job.processed === job.total && Number.isInteger(job.added) && job.added >= 0 &&
    Number.isInteger(job.duplicates) && job.duplicates >= 0 && job.added + job.duplicates === job.total;
}

function renderImportJobs(jobs) {
  const previous = importJobs;
  importJobs = jobs;
  const statesBefore = new Map((previous || []).map(job => [job.id, job.state]));
  const changed = jobs.some(job => job.state === "completed" && statesBefore.get(job.id) !== "completed");
  byId("import-progress").hidden = jobs.length === 0;
  if (JSON.stringify(previous) !== JSON.stringify(jobs)) {
    const order = {processing: 0, queued: 1, completed: 2, failed: 2};
    const rows = [...jobs].sort((a, b) => order[a.state] - order[b.state]).map(job => {
      const row = element("li");
      const id = element("code", "", job.id);
      const state = job.state === "processing" && job.processed === job.total ? "正在入库" : importStates[job.state];
      let detail = countFormat.format(job.processed) + " / " + countFormat.format(job.total) + " 条";
      if (job.state === "completed") {
        detail += " · 新增 " + countFormat.format(job.added) + " 个钱包，重复 " + countFormat.format(job.duplicates) + " 条";
      } else if (job.state === "failed" && job.error) {
        detail += " · " + job.error;
      }
      row.append(id, element("strong", job.state, state), element("span", "", detail));
      return row;
    });
    byId("import-jobs").replaceChildren(...rows);
  }
  return changed;
}

async function lookupImport(id) {
  const result = await api("/api/wallets/imports?request_id=" + encodeURIComponent(id));
  if (result.ok !== true || (result.job !== null && (!validImportJob(result.job) || result.job.id !== id))) {
    throw new Error("无法读取导入任务。");
  }
  return result.job;
}

async function refreshImportJobs() {
  const owner = session;
  if (!owner || blocked || document.hidden) return;
  clearTimeout(importTimer);
  const revision = ++importPoll;
  const current = () => session === owner && revision === importPoll;
  let delay = 12000;
  try {
    const data = await api("/api/wallets/imports");
    if (!current()) return;
    if (data.ok !== true || !Array.isArray(data.jobs) || !data.jobs.every(validImportJob)) {
      throw new Error("无法读取导入进度。");
    }
    const jobs = data.jobs;
    const pending = storedImportRequest();
    let notice = "";
    if (pending && !(importDraft?.sending && importDraft.requestId === pending)) {
      const included = jobs.some(job => job.id === pending);
      const recovered = included ? null : await lookupImport(pending);
      if (!current()) return;
      if (recovered) jobs.unshift(recovered);
      if (included || recovered) rememberImportRequest(pending, true);
      else notice = "上次提交尚未查到任务，可以重新提交该批私钥。";
    }
    const reload = renderImportJobs(jobs);
    message(byId("import-jobs-message"), notice);
    if (notice) byId("import-progress").hidden = false;
    if (jobs.some(job => job.state === "queued" || job.state === "processing")) delay = 1000;
    if (reload) await loadList(currentPage);
  } catch {
    if (!current()) return;
    byId("import-progress").hidden = false;
    message(byId("import-jobs-message"), "暂时无法更新导入进度，正在重新连接。", true);
    delay = 3500;
  } finally {
    if (current() && !document.hidden) importTimer = setTimeout(refreshImportJobs, delay);
  }
}

function normalizedImportKey(value) {
  if (value.length !== 64 || /[^0-9a-fA-F]/.test(value)) return null;
  const hex = value.toLowerCase();
  // Fixed-width lowercase hex and its unsigned integer have the same ordering.
  if (/^0+$/.test(hex) || hex >= secp256k1OrderHex) return null;
  return hex;
}

function skippedImportHint(text, skipped) {
  if (!skipped) return "没有输入私钥。请粘贴要导入的文本。";

  // Diagnostics run only after all entries were skipped. Keep only bounded, non-secret descriptions.
  const examples = new Map();
  let line = 1;
  let item = 0;
  for (const [token] of text.matchAll(/\r\n|[\r\n]|[^ \r\n]+/g)) {
    if (token[0] === "\r" || token[0] === "\n") {
      line++;
      item = 0;
      continue;
    }
    item++;
    const index = token.search(/[^0-9a-fA-F]/u);
    let reason;
    let at = "";
    if (index === -1) {
      if (token.length === 32) {
        reason = "解码后只有 16 字节，请复制钱包导出的完整私钥。";
      } else if (token.length === 64) {
        reason = /^0+$/.test(token) ? "私钥值不能为零。" : "数值超出 secp256k1 私钥范围。";
      } else {
        reason = "长度与要求不符。";
      }
    } else if (/^[•●∙·◦○*＊]+$/u.test(token)) {
      reason = "内容全是圆点或星号，请从原始文本重新复制。";
    } else {
      // Characters preceding the first mismatch are all single-byte digits or letters.
      at = `第 ${index + 1} 个字符`;
      const character = String.fromCodePoint(token.codePointAt(index));
      if (/[\p{Cc}\p{Cf}\p{Z}]/u.test(character)) {
        reason = "是不可见字符或特殊空白。";
      } else if (/[\uFF01-\uFF60\uFFE0-\uFFE6]/u.test(character)) {
        reason = "是全角字符。";
      } else if (/[g-zG-Z]/.test(character)) {
        reason = "是超出 A–F 范围的英文字母。";
      } else {
        reason = "是范围外的符号或文字。";
      }
    }
    if (examples.has(reason)) continue;
    let length = 0;
    for (const character of token) length++;
    examples.set(reason, `第 ${line} 行第 ${item} 项（${length} 个字符）${at}${reason}`);
    if (examples.size === 3) break;
  }
  return `共跳过 ${countFormat.format(skipped)} 项。每项须为 64 个十六进制字符（32 字节）。` +
    [...examples.values()].join(" ");
}

function closeImportDialog() {
  importDraft = null;
  byId("import-keys").value = "";
  message(byId("import-error"), "");
  const dialog = byId("import-dialog");
  if (dialog.open) dialog.close();
}

byId("import-open").addEventListener("click", () => {
  if (!session || loggingOut || blocked || importDraft) return;
  cancelKeyCopy();
  importDraft = {owner: session, requestId: null, sending: false};
  byId("import-keys").readOnly = false;
  byId("import-cancel").disabled = false;
  setBusy(byId("import-submit"), false, "导入私钥");
  byId("import-dialog").showModal();
  byId("import-keys").focus();
});
byId("import-keys").addEventListener("input", () => {
  if (importDraft && !importDraft.sending) importDraft.requestId = null;
  message(byId("import-error"), "");
});
byId("import-cancel").addEventListener("click", closeImportDialog);
byId("import-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  if (!importDraft?.sending) closeImportDialog();
});
byId("import-submit").addEventListener("click", async () => {
  const draft = importDraft;
  if (!draft || draft.sending || session !== draft.owner || blocked || loggingOut) return;
  const field = byId("import-keys");
  if (field.value.length > 1024 * 1024) {
    message(byId("import-error"), "输入文本过大，请分批提交。", true);
    return;
  }
  const keys = [];
  let skipped = 0;
  for (const [value] of field.value.matchAll(/[^ \r\n]+/g)) {
    const key = normalizedImportKey(value);
    if (key === null) {
      skipped++;
      continue;
    }
    if (keys.length === importKeyLimit) {
      message(byId("import-error"), "每次最多导入 " + countFormat.format(importKeyLimit) + " 条有效私钥，请分批提交。", true);
      return;
    }
    keys.push(key);
  }
  const total = keys.length;
  if (!total) {
    message(byId("import-error"), skippedImportHint(field.value, skipped));
    return;
  }
  draft.sending = true;
  field.readOnly = true;
  byId("import-cancel").disabled = true;
  setBusy(byId("import-submit"), true, "正在提交…");
  message(byId("import-error"), "");
  let job;
  try {
    if (!draft.requestId) draft.requestId = window.crypto.randomUUID();
    rememberImportRequest(draft.requestId);
    const request = api("/api/wallets/import", {method: "POST", respondAsync: true,
      body: {request_id: draft.requestId, keys}});
    keys.length = 0;
    const result = await request;
    if (result.ok !== true || !validImportJob(result.job) || result.job.id !== draft.requestId ||
        result.job.total !== total) throw new Error("无法确认任务编号。");
    job = result.job;
  } catch (error) {
    if (session !== draft.owner) return;
    if (error.status >= 400 && error.status < 500) {
      rememberImportRequest(draft.requestId, true);
    } else if (draft.requestId) {
      try { job = await lookupImport(draft.requestId); } catch { /* User may retry the same UUID. */ }
    }
    if (!job || job.total !== total) {
      if (importDraft !== draft || session !== draft.owner) return;
      message(byId("import-error"), error.status === 429 ? "暂时无法受理，请稍后重试。" :
        "提交尚未确认，可重试当前请求。", true);
      draft.sending = false;
      field.readOnly = false;
      byId("import-cancel").disabled = false;
      setBusy(byId("import-submit"), false, "重试提交");
      return;
    }
  }
  if (session !== draft.owner) return;
  rememberImportRequest(draft.requestId, true);
  if (importDraft === draft) {
    closeImportDialog();
    if (skipped) notify("已受理 " + countFormat.format(total) + " 条，已跳过 " + countFormat.format(skipped) + " 项。");
  }
  // Drop any pre-admission snapshot before displaying the durable receipt.
  ++importPoll;
  const existing = (importJobs || []).find(item => item.id === job.id);
  const latest = existing && (existing.state === "completed" || existing.state === "failed" ||
    (existing.state === "processing" && job.state === "queued")) ? existing : job;
  const old = (importJobs || []).filter(item => item.id !== job.id);
  const reload = renderImportJobs([latest, ...old]);
  message(byId("import-jobs-message"), "");
  if (reload) loadList(currentPage);
  refreshImportJobs();
});

function closeDeleteDialog() {
  deleteTarget = null;
  const dialog = byId("delete-dialog");
  if (dialog.open) dialog.close();
  byId("delete-address").textContent = "";
  message(byId("delete-error"), "");
}

function openDeleteDialog(address) {
  if (!session || blocked || loggingOut || deleteTarget) return;
  cancelKeyCopy();
  deleteTarget = {address, owner: session, sending: false};
  byId("delete-address").textContent = address;
  message(byId("delete-error"), "");
  byId("delete-cancel").disabled = false;
  setBusy(byId("delete-confirm"), false, "确认删除");
  byId("delete-dialog").showModal();
  byId("delete-cancel").focus();
}

byId("delete-cancel").addEventListener("click", closeDeleteDialog);
byId("delete-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  if (!deleteTarget?.sending) closeDeleteDialog();
});
byId("delete-confirm").addEventListener("click", async () => {
  const target = deleteTarget;
  if (!target || target.sending || session !== target.owner || blocked || loggingOut) return;
  target.sending = true;
  const {address} = target;
  setBusy(byId("delete-confirm"), true, "正在删除…");
  byId("delete-cancel").disabled = true;
  message(byId("delete-error"), "");
  try {
    const result = await api("/api/wallets/delete", {method: "POST", body: {address}});
    if (deleteTarget !== target || session !== target.owner) return;
    if (result.ok !== true || result.address !== address || typeof result.deleted !== "boolean") {
      throw new Error("删除结果尚未确认，请重试。");
    }
    closeDeleteDialog();
    message(byId("wallet-message"), (result.deleted ? "已删除钱包。 " : "该钱包已从列表移除。 ") + address);
    await loadList(currentPage);
  } catch (error) {
    if (deleteTarget !== target || session !== target.owner) return;
    message(byId("delete-error"), error.message, true);
    target.sending = false;
    byId("delete-cancel").disabled = false;
    setBusy(byId("delete-confirm"), false, "重试删除");
    byId("delete-cancel").focus();
  }
});

async function loadList(page) {
  if (!session) return;
  cancelKeyCopy();
  clearTimeout(searchTimer);
  const requestId = ++latestList;
  const query = byId("query").value.trim();
  const status = byId("status").value;
  const params = new URLSearchParams({page: String(page), status, q: query});
  byId("prev").disabled = true;
  byId("next").disabled = true;
  byId("table-wrapper").hidden = true;
  byId("page-info").textContent = "—";
  message(byId("list-message"), "正在加载钱包记录…");
  try {
    const data = await api("/api/overview?" + params.toString());
    if (requestId !== latestList || !session) return;
    currentPage = data.page || 1;
    pageCount = data.pages || 1;
    for (const key of ["total", ...statKeys]) {
      byId("count-" + key).textContent = countFormat.format(data.counts[key]);
    }
    byId("rows").replaceChildren(...data.rows.map(recordRow));
    byId("table-wrapper").hidden = false;
    const emptyText = query || status !== "all" ? "没有与当前条件匹配的地址。" : "暂无钱包，点击「生成钱包」即可创建。";
    message(byId("list-message"), data.rows.length ? "" : emptyText);
    byId("page-info").textContent = "第 " + currentPage + " / " + pageCount + " 页";
    byId("prev").disabled = currentPage <= 1;
    byId("next").disabled = currentPage >= pageCount;
  } catch (error) {
    if (requestId === latestList && session) message(byId("list-message"), error.message, true);
  }
}

byId("filters").addEventListener("submit", (event) => {
  event.preventDefault();
  loadList(1);
});
byId("query").addEventListener("input", () => {
  cancelKeyCopy();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadList(1), 320);
});
byId("status").addEventListener("change", () => loadList(1));
byId("prev").addEventListener("click", () => loadList(currentPage - 1));
byId("next").addEventListener("click", () => loadList(currentPage + 1));

async function checkWallet(address) {
  if (activeChecks.has(address)) return activeChecks.get(address);
  const request = api("/api/wallets/check", {method: "POST", body: {address}});
  activeChecks.set(address, request);
  try {
    return await request;
  } finally {
    if (activeChecks.get(address) === request) activeChecks.delete(address);
  }
}

function reportCheck(result, address, output) {
  if (result.ok !== true || result.address !== address) throw new Error("地址查询响应异常");
  if (result.deferred === true) {
    const reasons = {rate: "已达到每秒限速", daily: "钱包查询额度已用完", upstream: "TronGrid 暂时限流"};
    const when = new Date(result.wait_until * 1000);
    if (Object.hasOwn(reasons, result.reason) && Number.isFinite(when.getTime())) {
      message(output, address + " · " + reasons[result.reason] +
        "，可在 " + dateFormat.format(when) + " 后重试。");
      return;
    }
  }
  if (result.superseded === true) {
    message(output, address + " · 已有更新的查询结果，请查看钱包记录。");
    return;
  }
  if (result.last_result === "query_error") {
    message(output, address + " · 查询失败" + (result.last_error ? "（" + result.last_error + "）" : ""), true);
    return;
  }
  if (!["active", "inactive"].includes(result.last_result)) throw new Error("激活状态响应异常");
  const parts = [address, labels[result.last_result]];
  if (result.status_only === true) {
    message(output, parts.join(" · ") + "。可在「公开地址查询」中输入地址，单独查看余额和授权。");
    return;
  }
  const observation = result.manual_observation;
  const trx = formatBalanceUnits(observation?.trx_sun);
  if (trx === null) throw new Error("TRX 余额响应异常");
  parts.push(trx + " TRX");
  if (result.last_result === "inactive") {
    parts.push("已跳过 USDT 和授权查询");
    message(output, parts.join(" · "));
    return;
  }
  const usdt = formatBalanceUnits(observation.usdt_micro);
  if (usdt === null) throw new Error("USDT 余额响应异常");
  const authorized = observation.owner_authorized;
  parts.push(usdt + " USDT");
  if (typeof authorized === "boolean") {
    parts.push("授权" + (authorized ? "是" : "否"));
    message(output, parts.join(" · ") + " ");
    output.append(ownerDot(authorized));
  } else {
    parts.push("授权未确认");
    message(output, parts.join(" · "));
  }
}

async function manualCheck(address, button) {
  const owner = session;
  if (!owner || loggingOut || blocked || button.disabled) return;
  cancelKeyCopy();
  const checkId = ++latestManualCheck;
  const current = () => session === owner && !loggingOut && !blocked && checkId === latestManualCheck;
  const output = byId("row-check-result");
  message(output, address + " · 查询中…");
  const idleLabel = button.textContent;
  setBusy(button, true, "查询中…");
  try {
    const result = await checkWallet(address);
    if (current()) reportCheck(result, address, output);
  } catch (error) {
    if (current()) message(output, address + " · " + error.message, true);
  } finally {
    if (session === owner) await loadList(currentPage);
    setBusy(button, false, idleLabel);
  }
}

byId("create-wallet").addEventListener("click", async () => {
  const owner = session;
  if (!owner || loggingOut || blocked || creatingSession === owner || byId("create-wallet").disabled) return;
  creatingSession = owner;
  cancelKeyCopy();
  const button = byId("create-wallet");
  setBusy(button, true, "生成中…");
  let requestId;
  let address = "";
  let requestSent = false;
  try {
    requestId = pendingRequest();
    if (!requestId) {
      requestId = window.crypto.randomUUID();
      window.sessionStorage.setItem(pendingSlot, requestId);
    }
    message(byId("wallet-message"), "正在确认钱包生成结果…");
    requestSent = true;
    const result = await api("/api/wallets", {method: "POST", body: {request_id: requestId}});
    if (session !== owner) return;
    if (result.ok !== true || typeof result.address !== "string" ||
        !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(result.address) || typeof result.created !== "boolean") {
      throw new Error("钱包生成响应异常");
    }
    address = result.address;
    if (pendingRequest() === requestId) window.sessionStorage.removeItem(pendingSlot);
    byId("filters").reset();
    message(byId("wallet-message"), (result.created ? "钱包已生成，已列为待查询。 " : "已找回上次生成的钱包。 ") + address);
  } catch (error) {
    if (session !== owner) return;
    if (error.message === "该生成请求对应的钱包已删除") {
      if (pendingRequest() === requestId) window.sessionStorage.removeItem(pendingSlot);
      requestSent = false;
      message(byId("wallet-message"), "上次请求对应的钱包已删除，可重新生成钱包。");
    } else if (address) {
      message(byId("wallet-message"), "钱包已保存。 " + address, true);
    } else if (requestSent) {
      message(byId("wallet-message"), "生成结果尚未确认，请点击「重试生成」恢复同一请求。" + error.message, true);
    } else {
      message(byId("wallet-message"), "未发送生成请求，浏览器需要安全连接和可用的会话存储。", true);
    }
  } finally {
    if (creatingSession === owner) creatingSession = null;
    if (session === owner) {
      setBusy(button, false, requestSent && !address ? "重试生成" : "生成钱包");
      if (requestSent) await loadList(address ? 1 : currentPage);
    }
  }
});

init();

