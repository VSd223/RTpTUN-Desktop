const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

let config = null;
let tunnelState = "disconnected";
let isAdmin = false;
let editingProfileId = null;

let connectedAtMs = null;
let timerInterval = null;
let lastUpMB = 0;
let lastDownMB = 0;
let logBuffer = [];

const $ = (id) => document.getElementById(id);

const SVG_LOCK = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
const SVG_DOTS = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;
const SVG_REFRESH = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`;
const SVG_CHEVRON = `<svg class="mini-ico muted chevron-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>`;
const SVG_GLOBE = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>`;

function flagSvg(code) {
  switch ((code || "").toUpperCase()) {
    case "FI":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#fff"/><rect x="8" width="5" height="20" fill="#003580"/><rect y="7.5" width="28" height="5" fill="#003580"/></svg>`;
    case "NL":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="6.7" fill="#ae1c28"/><rect y="6.7" width="28" height="6.6" fill="#fff"/><rect y="13.3" width="28" height="6.7" fill="#21468b"/></svg>`;
    case "DE":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="6.7" fill="#111"/><rect y="6.7" width="28" height="6.6" fill="#dd0000"/><rect y="13.3" width="28" height="6.7" fill="#ffce00"/></svg>`;
    case "RU":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="6.7" fill="#fff"/><rect y="6.7" width="28" height="6.6" fill="#0039a6"/><rect y="13.3" width="28" height="6.7" fill="#d52b1e"/></svg>`;
    case "PL":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="10" fill="#fff"/><rect y="10" width="28" height="10" fill="#dc143c"/></svg>`;
    case "FR":
      return `<svg viewBox="0 0 28 20"><rect width="9.3" height="20" fill="#002395"/><rect x="9.3" width="9.4" height="20" fill="#fff"/><rect x="18.7" width="9.3" height="20" fill="#ed2939"/></svg>`;
    case "SE":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#006aa7"/><rect x="8" width="4" height="20" fill="#fecc00"/><rect y="8" width="28" height="4" fill="#fecc00"/></svg>`;
    case "TR":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#e30a17"/><circle cx="11" cy="10" r="4.5" fill="#fff"/><circle cx="12.4" cy="10" r="3.6" fill="#e30a17"/><circle cx="16.5" cy="10" r="1.4" fill="#fff"/></svg>`;
    case "US":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#b22234"/><rect y="3" width="28" height="2.5" fill="#fff"/><rect y="8" width="28" height="2.5" fill="#fff"/><rect y="13" width="28" height="2.5" fill="#fff"/><rect width="12" height="11" fill="#3c3b6e"/></svg>`;
    case "GB":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#012169"/><path d="M0 0L28 20M28 0L0 20" stroke="#fff" stroke-width="3"/><path d="M0 0L28 20M28 0L0 20" stroke="#c8102e" stroke-width="1.5"/><rect x="11.5" width="5" height="20" fill="#fff"/><rect y="7.5" width="28" height="5" fill="#fff"/><rect x="12.5" width="3" height="20" fill="#c8102e"/><rect y="8.5" width="28" height="3" fill="#c8102e"/></svg>`;
    case "KZ":
      return `<svg viewBox="0 0 28 20"><rect width="28" height="20" fill="#00afca"/><circle cx="14" cy="10" r="4" fill="#fec50c"/></svg>`;
    default:
      return SVG_GLOBE;
  }
}

function showToast(msg, isError = false) {
  const box = $("toastContainer");
  const el = document.createElement("div");
  el.className = `toast${isError ? " err" : ""}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    setTimeout(() => el.remove(), 200);
  }, 3200);
}

function presetsForMode(mode) {
  if (mode === "teams") return [9, 18, 27, 36, 45, 54];
  if (mode === "cookies") return [1, 2, 4, 6, 8];
  return [9, 18, 27, 36, 54, 81, 108];
}

function clampWorkers(val, mode) {
  const presets = presetsForMode(mode);
  const min = presets[0];
  const max = presets[presets.length - 1];
  let v = Math.max(min, Math.min(max, Number(val) || min));
  if (mode === "teams" || mode === "anonymous") {
    v = Math.max(9, Math.round(v / 9) * 9);
  }
  return Math.min(max, v);
}

function formatBytesPerSec(bps) {
  if (!bps || bps < 1) return "0 B/s";
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

const pingCache = new Map();
let pingChecking = false;

function formatPingMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} с`;
  return `${ms} мс`;
}

function updatePingChipUI(profileId) {
  const btn = $("pingBtn");
  const label = $("pingLabel");
  if (!btn || !label) return;
  const isConnected = tunnelState === "connected";
  btn.disabled = !isConnected;
  btn.title = isConnected
    ? "Проверить пинг до сервера (P)"
    : "Пинг доступен только при включённом VPN";
  btn.classList.remove("is-checking", "ping-ok", "ping-mid", "ping-err", "ping-pop");
  if (!isConnected || !profileId || !pingCache.has(profileId)) {
    label.textContent = "Пинг";
    return;
  }
  const val = pingCache.get(profileId);
  if (val === null) {
    label.textContent = "Таймаут";
    btn.classList.add("ping-err");
  } else {
    label.textContent = formatPingMs(val);
    btn.classList.add(val < 120 ? "ping-ok" : val < 280 ? "ping-mid" : "ping-err");
  }
}

async function pingProfile(p, fromChip = false) {
  if (tunnelState !== "connected") {
    showToast("Пинг доступен только при включённом VPN", true);
    return;
  }
  if (!p || !p.peer) {
    showToast("Сначала выберите сервер", true);
    return;
  }
  if (pingChecking) return;
  pingChecking = true;

  const btn = $("pingBtn");
  const label = $("pingLabel");
  if (fromChip || p.id === config?.active_profile_id) {
    btn.classList.remove("ping-ok", "ping-mid", "ping-err", "ping-pop");
    btn.classList.add("is-checking");
    label.textContent = "Пинг...";
  }

  try {
    const ms = await invoke("ping_server", { peer: p.peer });
    pingCache.set(p.id, ms);
    if (p.id === config?.active_profile_id) {
      updatePingChipUI(p.id);
      void btn.offsetWidth;
      btn.classList.add("ping-pop");
    }
    if (!fromChip) {
      showToast(`${p.name || "Сервер"}: ${formatPingMs(ms)}`);
    }
  } catch (err) {
    pingCache.set(p.id, null);
    if (p.id === config?.active_profile_id) {
      updatePingChipUI(p.id);
      void btn.offsetWidth;
      btn.classList.add("ping-pop");
    }
    showToast(`${p.name || "Сервер"}: ${err}`, true);
  } finally {
    pingChecking = false;
    renderProfiles();
  }
}

const geoPending = new Set();
const geoQueue = [];
let geoRunning = false;
let persistTimer = null;

function schedulePersistConfig() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistConfig();
  }, 300);
}

async function processGeoQueue() {
  if (geoRunning) return;
  geoRunning = true;
  while (geoQueue.length > 0) {
    const p = geoQueue.shift();
    if (!p || !p.peer || p.country_code) continue;
    try {
      const cc = await invoke("resolve_geoip", { peer: p.peer });
      if (cc && cc !== "RT") {
        p.country_code = cc;
        schedulePersistConfig();
        document.querySelectorAll(`[data-prof-flag="${p.id}"]`).forEach((el) => {
          el.innerHTML = flagSvg(cc);
          el.title = cc;
        });
        if (config?.active_profile_id === p.id) {
          $("activeServerFlag").innerHTML = flagSvg(cc);
        }
      }
    } catch {}
    geoPending.delete(p.id);
  }
  geoRunning = false;
}

function ensureGeoIp(p) {
  if (!p || !p.peer || p.country_code || geoPending.has(p.id)) return;
  geoPending.add(p.id);
  geoQueue.push(p);
  processGeoQueue();
}

function getProfileCountryCode(p) {
  if (!p) return "RT";
  if (p.country_code) return p.country_code;
  ensureGeoIp(p);
  return "RT";
}

function applyThemeAndPalette() {
  if (!config) return;
  const theme = config.theme_mode || "dark";
  const palette = config.accent_palette || "indigo";
  const collapsed = localStorage.getItem("sidebar_collapsed") === "1";
  document.body.className = `theme-${theme} palette-${palette}${config.animations_enabled === false ? " no-anim" : ""}${collapsed ? " sidebar-collapsed" : ""}`;

  document.querySelectorAll("#themeModeGroup .seg-mini").forEach((b) => {
    b.classList.toggle("active", b.dataset.theme === theme);
  });
  document.querySelectorAll("#paletteGroup .swatch").forEach((b) => {
    b.classList.toggle("active", b.dataset.palette === palette);
  });
  $("animationsToggle").checked = config.animations_enabled !== false;
  $("detailedLogsToggle").checked = !!config.detailed_logs;
}

const PIPE_RANK = { "": 0, active: 1, ok: 2, err: 2 };
const pipeRankState = { "pipe-vk": 0, "pipe-turn": 0, "pipe-dtls": 0, "pipe-tun": 0 };

function setPipeStep(id, state, sub, force = false) {
  const rank = PIPE_RANK[state] ?? 0;
  const prev = pipeRankState[id] ?? 0;
  if (!force && (rank < prev || (prev === 2 && state === "err"))) return;
  pipeRankState[id] = rank;
  const el = $(id);
  const subEl = $(`${id}-sub`);
  if (!el || !subEl) return;
  el.className = `pipe-step ${state}`;
  subEl.textContent = sub;
}

function resetPipeline() {
  setPipeStep("pipe-vk", "", "Ожидание", true);
  setPipeStep("pipe-turn", "", "Ожидание", true);
  setPipeStep("pipe-dtls", "", "Ожидание", true);
  setPipeStep("pipe-tun", "", "Отключено", true);
}

let authErrorCountdownTimer = null;

function clearAuthErrorBanner() {
  if (authErrorCountdownTimer) {
    clearInterval(authErrorCountdownTimer);
    authErrorCountdownTimer = null;
  }
  const banner = $("connectErrorBanner");
  if (banner) banner.classList.add("hidden");
}

function triggerPasswordErrorDisconnect(reasonText) {
  if (authErrorCountdownTimer || tunnelState === "disconnected") return;
  let sec = 5;
  const banner = $("connectErrorBanner");
  const textEl = $("connectErrorText");
  const updateMsg = () => {
    textEl.textContent = `${reasonText} — отключение через ${sec} сек...`;
  };
  updateMsg();
  banner.classList.remove("hidden");
  showToast(reasonText, true);

  authErrorCountdownTimer = setInterval(async () => {
    sec -= 1;
    if (sec <= 0) {
      clearAuthErrorBanner();
      if (tunnelState !== "disconnected") {
        const st = await invoke("stop_tunnel");
        updateStatusUI(st.state, st.is_admin);
      }
    } else {
      updateMsg();
    }
  }, 1000);
}

function updatePipelineFromLine(line) {
  if (line.includes("[VK Teams]") || line.includes("VK auth mode")) {
    if (line.includes("Credentials received") || line.includes("Креды OK")) {
      setPipeStep("pipe-vk", "ok", "Готово");
      setPipeStep("pipe-turn", "active", "Подключение...");
    } else if (line.includes("Failed")) {
      setPipeStep("pipe-vk", "err", "Ошибка");
    } else {
      setPipeStep("pipe-vk", "active", "Авторизация...");
    }
  }
  if (line.includes("[СЕССИЯ #") && line.includes("Relay:")) {
    setPipeStep("pipe-turn", "ok", "Relay активен");
    setPipeStep("pipe-dtls", "active", "Handshake...");
  }
  if (
    line.includes("[DTLS] Соединение установлено") ||
    line.includes("[ПРЯМОЙ] Без DTLS") ||
    line.includes("[READY] Туннель готов к работе")
  ) {
    setPipeStep("pipe-dtls", "ok", line.includes("[ПРЯМОЙ]") ? "AEAD OK" : "DTLS OK");
  }
  if (
    line.includes("[TUN] Wintun") ||
    line.includes("SOCKS5") ||
    line.includes("Userspace WireGuard up")
  ) {
    setPipeStep("pipe-tun", "ok", "Активен");
  }
  if (
    line.includes("error 486") ||
    line.includes("Квота 486") ||
    line.includes("Квота relay") ||
    line.includes("Ошибка Wintun")
  ) {
    setPipeStep("pipe-turn", "err", "Квота / Ошибка");
  }

  const lower = line.toLowerCase();
  if (
    tunnelState !== "connected" &&
    (lower.includes("fatal_auth") ||
      lower.includes("неверный пароль") ||
      lower.includes("пароль отключ") ||
      lower.includes("ошибка wrap/rtp") ||
      lower.includes("проверьте пароль") ||
      lower.includes("не ответил на wrap"))
  ) {
    setPipeStep("pipe-dtls", "err", "Неверный пароль");
    triggerPasswordErrorDisconnect("Ошибка: пароль подключения неверный");
  }
}

function startTimer() {
  if (timerInterval) return;
  connectedAtMs = Date.now();
  timerInterval = setInterval(() => {
    const sec = Math.floor((Date.now() - connectedAtMs) / 1000);
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    $("statTimer").textContent = `${m}:${s}`;
  }, 1000);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  connectedAtMs = null;
  lastUpMB = 0;
  lastDownMB = 0;
  $("statTimer").textContent = "00:00";
  $("statUp").textContent = "0 B/s";
  $("statDown").textContent = "0 B/s";
}

async function persistConfig() {
  if (!config) return;
  try {
    await invoke("save_config", { config });
  } catch (e) {
    appendLog(`[UI] Ошибка сохранения: ${e}`);
  }
}

function normalizeGroupKey(line) {
  const noTime = line.replace(/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s*/, "");
  return noTime
    .replace(/#\d+/g, "#N")
    .replace(/всего:\s*\d+/g, "всего: N")
    .replace(/Relay:\s*[\d.:]+/g, "Relay: ...")
    .replace(/TURN TCP \([\d.:]+\)/g, "TURN TCP (...)");
}

function renderLogsView() {
  const view = $("logsView");
  view.innerHTML = "";
  const detailed = !!config?.detailed_logs;

  const byKey = new Map();
  const items = [];

  for (const line of logBuffer) {
    if (!detailed) {
      if (
        line.includes("[ДЕБАГ]") ||
        line.includes("[СТАТИСТИКА]") ||
        line.includes("Передача эстафеты") ||
        line.includes("Рукопожатие (Handshake)") ||
        line.includes("TURN TCP (") ||
        line.includes("[ГРУППА #") && line.includes("Ожидание сигнала")
      ) {
        continue;
      }
      const key = normalizeGroupKey(line);
      if (byKey.has(key)) {
        const entry = byKey.get(key);
        entry.count += 1;
        entry.text = line;
      } else {
        const entry = { text: line, count: 1 };
        byKey.set(key, entry);
        items.push(entry);
      }
    } else {
      items.push({ text: line, count: 1 });
    }
  }

  for (const item of items.slice(-300)) {
    const div = document.createElement("div");
    div.className = "log-line";
    const lower = item.text.toLowerCase();
    if (lower.includes("ошиб") || lower.includes("error") || lower.includes("fatal") || lower.includes("fail")) {
      div.classList.add("log-err");
    } else if (lower.includes("поднят") || lower.includes("socks5") || lower.includes("установлено") || lower.includes("готов к работе")) {
      div.classList.add("log-ok");
    } else if (item.text.includes("[TUN]") || item.text.includes("[КЛИЕНТ]") || item.text.includes("[VK Teams]")) {
      div.classList.add("log-info");
    }
    div.textContent = item.text;
    if (item.count > 1) {
      const badge = document.createElement("span");
      badge.className = "log-count";
      badge.textContent = `x${item.count}`;
      div.appendChild(badge);
    }
    view.appendChild(div);
  }
  view.scrollTop = view.scrollHeight;
}

let logsRenderScheduled = false;

function scheduleLogsRender() {
  if (logsRenderScheduled) return;
  logsRenderScheduled = true;
  requestAnimationFrame(() => {
    logsRenderScheduled = false;
    renderLogsView();
  });
}

function appendLog(line) {
  const m = line.match(/↓([\d.]+)\s*МБ\s*\/\s*↑([\d.]+)\s*МБ/);
  if (m && tunnelState === "connected") {
    const downMB = parseFloat(m[1]) || 0;
    const upMB = parseFloat(m[2]) || 0;
    const dDown = Math.max(0, downMB - lastDownMB);
    const dUp = Math.max(0, upMB - lastUpMB);
    lastDownMB = downMB;
    lastUpMB = upMB;
    $("statDown").textContent = formatBytesPerSec((dDown * 1024 * 1024) / 3);
    $("statUp").textContent = formatBytesPerSec((dUp * 1024 * 1024) / 3);
  }

  updatePipelineFromLine(line);
  logBuffer.push(line);
  if (logBuffer.length > 800) {
    logBuffer = logBuffer.slice(-600);
  }
  scheduleLogsRender();
}

let connectTimeoutTimer = null;

function clearConnectTimeout() {
  if (connectTimeoutTimer) {
    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = null;
  }
}

function updateStatusUI(state, adminFlag) {
  tunnelState = state;
  if (typeof adminFlag === "boolean") isAdmin = adminFlag;

  const pill = $("sidebarStatus");
  const pillText = $("sidebarStatusText");
  const btn = $("powerBtn");
  const btnLabel = $("powerBtnLabel");
  const wrap = btn.parentElement;

  pill.className = `status-pill ${state}`;
  btn.className = `power-circle ${state}`;
  if (getCooldownRemainingSec() > 0) btn.classList.add("cooldown");
  wrap.classList.toggle("is-connected", state === "connected");
  wrap.classList.toggle("is-connecting", state === "connecting");
  $("activeServerCheck").classList.toggle("hidden", state !== "connected");

  if (state === "connected") {
    clearConnectTimeout();
    clearAuthErrorBanner();
    pillText.textContent = "Подключено";
    if (btnLabel) btnLabel.textContent = "Включено";
    startTimer();
  } else if (state === "connecting") {
    pillText.textContent = "Подключение...";
    if (btnLabel) btnLabel.textContent = "Включение...";
    setPipeStep("pipe-vk", "active", "Старт...");
    clearConnectTimeout();
    connectTimeoutTimer = setTimeout(() => {
      if (tunnelState === "connecting") {
        setPipeStep("pipe-dtls", "err", "Таймаут / Пароль");
        triggerPasswordErrorDisconnect("Ошибка: пароль неверный или сервер не отвечает");
      }
    }, 15000);
  } else {
    clearConnectTimeout();
    pillText.textContent = "Отключено";
    if (btnLabel) btnLabel.textContent = "Выключено";
    stopTimer();
    resetPipeline();
  }

  const badge = $("adminBadge");
  if (isAdmin) {
    badge.textContent = "Администратор";
    badge.classList.add("ok");
  } else {
    badge.textContent = "Обычный";
    badge.classList.remove("ok");
  }
  renderConnMode();
  if (!pingChecking) updatePingChipUI(config?.active_profile_id);
}

function renderConnMode() {
  if (!config) return;
  const isSocks = config.connection_mode === "socks";
  const isRaw = !isSocks && config.tunnel_protocol === "raw";
  const activeKey = isSocks ? "socks" : isRaw ? "wintun-raw" : "wintun-wg";
  document.querySelectorAll("#connModeGroup .mode-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.conn === activeKey);
  });
  $("tunAdminBanner").classList.toggle("hidden", isSocks || isAdmin);
  $("socksOptionsRow").classList.toggle("hidden", !isSocks);
}

function renderWorkers() {
  const mode = config.vk_auth_mode;
  const presets = presetsForMode(mode);
  const slider = $("workersSlider");
  slider.min = presets[0];
  slider.max = presets[presets.length - 1];
  slider.step = mode === "cookies" ? 1 : 9;
  config.workers = clampWorkers(config.workers, mode);
  slider.value = config.workers;
  $("workersBadge").textContent = `${config.workers} потоков`;
}

function renderAuthMode() {
  const mode = config.vk_auth_mode;
  document.querySelectorAll("#authModeGroup .seg-mini").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  $("cookiesBlock").classList.toggle("hidden", mode !== "cookies");

  if (mode === "teams") {
    $("authModeHint").textContent = "Без хешей и капчи";
  } else if (mode === "cookies") {
    $("authModeHint").textContent = "1 хеш + cookies";
  } else {
    $("authModeHint").textContent = "Нужны VK-хеши";
  }
  renderWorkers();
}

function closeCtxMenu() {
  $("ctxMenu").classList.add("hidden");
}

function openCtxMenu(anchorEl, items) {
  const menu = $("ctxMenu");
  menu.innerHTML = "";
  items.forEach((item) => {
    const btn = document.createElement("button");
    btn.className = `ctx-item${item.danger ? " danger" : ""}`;
    btn.textContent = item.label;
    btn.onclick = (e) => {
      e.stopPropagation();
      closeCtxMenu();
      item.action();
    };
    menu.appendChild(btn);
  });
  menu.classList.remove("hidden");
  const rect = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 180;
  const mh = menu.offsetHeight || 120;
  const left = Math.min(window.innerWidth - mw - 12, Math.max(12, rect.right - mw));
  const top = Math.min(window.innerHeight - mh - 12, rect.bottom + 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

document.addEventListener("click", (e) => {
  if (!e.target.closest("#ctxMenu") && !e.target.closest(".dots-btn")) {
    closeCtxMenu();
  }
});

const TUNNEL_COOLDOWN_MS = 3000;
let tunnelCooldownUntil = 0;
let tunnelCooldownTimer = null;
let isTunnelSwitching = false;

function getCooldownRemainingSec() {
  const left = tunnelCooldownUntil - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

function startTunnelCooldown(reasonPrefix = "Подождите") {
  tunnelCooldownUntil = Date.now() + TUNNEL_COOLDOWN_MS;
  if (tunnelCooldownTimer) clearInterval(tunnelCooldownTimer);
  const btn = $("powerBtn");
  const btnLabel = $("powerBtnLabel");
  const tick = () => {
    const sec = getCooldownRemainingSec();
    if (sec <= 0) {
      clearInterval(tunnelCooldownTimer);
      tunnelCooldownTimer = null;
      btn.classList.remove("cooldown");
      btn.disabled = false;
      if (!isTunnelSwitching) {
        $("sidebarStatusText").textContent =
          tunnelState === "connected"
            ? "Подключено"
            : tunnelState === "connecting"
            ? "Подключение..."
            : "Отключено";
        if (btnLabel) {
          btnLabel.textContent =
            tunnelState === "connected"
              ? "Включено"
              : tunnelState === "connecting"
              ? "Включение..."
              : "Выключено";
        }
      }
      return;
    }
    btn.classList.add("cooldown");
    btn.disabled = true;
    if (btnLabel) {
      btnLabel.textContent = isTunnelSwitching ? `Смена (${sec}с)` : `Пауза (${sec}с)`;
    }
    if (isTunnelSwitching) {
      $("sidebarStatusText").textContent = `${reasonPrefix} (${sec}с)...`;
    }
  };
  tick();
  tunnelCooldownTimer = setInterval(tick, 250);
}

async function startTunnelFresh() {
  clearAuthErrorBanner();
  logBuffer = [];
  lastUpMB = 0;
  lastDownMB = 0;
  resetPipeline();
  renderLogsView();
  await persistConfig();
  const st = await invoke("start_tunnel", { config });
  updateStatusUI(st.state, st.is_admin);
}

async function selectProfile(p) {
  if (isTunnelSwitching) {
    showToast("Переключение уже выполняется...", false);
    return;
  }
  const wasDifferent = config.active_profile_id !== p.id;
  config.active_profile_id = p.id;
  if (p.vk_auth_mode) config.vk_auth_mode = p.vk_auth_mode;
  if (p.workers) config.workers = p.workers;
  await persistConfig();
  renderAll();

  if (wasDifferent && tunnelState !== "disconnected") {
    isTunnelSwitching = true;
    try {
      clearAuthErrorBanner();
      showToast(`Переключение на ${p.name || "сервер"}...`);
      const st = await invoke("stop_tunnel");
      updateStatusUI(st.state, st.is_admin);
      startTunnelCooldown("Переключение");
      await new Promise((r) => setTimeout(r, TUNNEL_COOLDOWN_MS));
      if (config.active_profile_id === p.id && tunnelState === "disconnected") {
        startTunnelCooldown();
        await startTunnelFresh();
      }
    } catch (err) {
      appendLog(`[ОШИБКА] ${err}`);
      showToast(String(err), true);
    } finally {
      isTunnelSwitching = false;
    }
  }
}

let manualGroupCollapsed = false;

function buildServerRow(p, idx = 0) {
  const isActive = p.id === config.active_profile_id;
  const row = document.createElement("div");
  row.className = `server-row ${isActive ? "active" : ""}`;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.style.setProperty("--row-i", String(Math.min(idx, 12)));
  const code = getProfileCountryCode(p);
  const authTag = (p.vk_auth_mode || config.vk_auth_mode || "teams").toUpperCase();
  const lockTag = p.is_read_only ? `<span class="tag-lock">${SVG_LOCK}</span>` : "";
  const cachedPing = pingCache.has(p.id) ? pingCache.get(p.id) : undefined;
  const pingMeta =
    cachedPing === undefined
      ? ""
      : cachedPing === null
      ? ` · <span style="color:var(--red)">таймаут</span>`
      : ` · <span style="color:${cachedPing < 120 ? "var(--ok)" : cachedPing < 280 ? "var(--amber)" : "var(--red)"}">${formatPingMs(cachedPing)}</span>`;

  row.innerHTML = `
    <div class="server-left">
      <span class="flag-box" data-prof-flag="${p.id}" title="${code}">${flagSvg(code)}</span>
      <div class="server-info">
        <div class="server-title">${p.name || "Без названия"}</div>
        <div class="server-tags">
          <span class="tag-pill">${authTag}</span>
          <span class="tag-auth">${p.workers || config.workers} потоков${pingMeta}</span>
          ${lockTag}
        </div>
      </div>
    </div>
    <div class="server-right">
      ${isActive ? `<span class="status-tag">Выбран</span>` : ""}
      <button class="dots-btn menu-btn" title="Действия">${SVG_DOTS}</button>
    </div>
  `;

  row.onclick = (e) => {
    if (e.target.closest(".dots-btn")) return;
    selectProfile(p);
  };
  row.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      if (e.target.closest(".dots-btn")) return;
      e.preventDefault();
      selectProfile(p);
    }
  };
  const menuBtn = row.querySelector(".menu-btn");
  menuBtn.onclick = (e) => {
    e.stopPropagation();
    openCtxMenu(menuBtn, [
      {
        label: "Выбрать сервер",
        action: () => selectProfile(p),
      },
      {
        label: "Проверить пинг",
        action: () => pingProfile(p, false),
      },
      {
        label: p.is_read_only ? "Хеши и cookies" : "Редактировать",
        action: () => openProfileModal(p),
      },
      {
        label: "Удалить сервер",
        danger: true,
        action: () => {
          config.profiles = config.profiles.filter((x) => x.id !== p.id);
          if (config.active_profile_id === p.id) {
            config.active_profile_id = config.profiles[0]?.id || "";
          }
          persistConfig();
          renderAll();
        },
      },
    ]);
  };
  return row;
}

function formatTrafficMb(mb) {
  if (!mb || mb <= 0) return "0 MB";
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function buildGroupCard(sub, list) {
  const isSub = !!sub;
  const collapsed = isSub ? !!sub.collapsed : manualGroupCollapsed;
  const card = document.createElement("div");
  card.className = `group-card${collapsed ? " is-collapsed" : ""}`;

  const header = document.createElement("div");
  header.className = "group-header clickable";

  const titleRow = document.createElement("div");
  titleRow.className = "group-title-row";
  titleRow.innerHTML = SVG_CHEVRON;

  const nameSpan = document.createElement("span");
  nameSpan.className = "group-name";
  nameSpan.textContent = isSub ? (sub.name || "ПОДПИСКА").toUpperCase() : "ОТДЕЛЬНЫЕ СЕРВЕРЫ";
  titleRow.appendChild(nameSpan);

  if (isSub) {
    const metaParts = [];
    if (sub.traffic_used_mb > 0 || sub.traffic_limit_mb > 0) {
      const used = formatTrafficMb(sub.traffic_used_mb);
      const lim = sub.traffic_limit_mb > 0 ? formatTrafficMb(sub.traffic_limit_mb) : "∞";
      metaParts.push(`${used} / ${lim}`);
    }
    if (sub.updated_at) metaParts.push(sub.updated_at);
    if (metaParts.length > 0) {
      const metaSpan = document.createElement("span");
      metaSpan.className = "sub-info-text";
      metaSpan.textContent = `• ${metaParts.join(" • ")}`;
      titleRow.appendChild(metaSpan);
    }
  }

  const groupMeta = document.createElement("div");
  groupMeta.className = "group-meta";

  if (isSub && sub.source_url) {
    const refBtn = document.createElement("button");
    refBtn.className = "dots-btn";
    refBtn.title = "Обновить подписку";
    refBtn.innerHTML = SVG_REFRESH;
    refBtn.onclick = async (e) => {
      e.stopPropagation();
      showToast(`Обновление «${sub.name || "подписки"}»...`);
      await runImport(sub.source_url, sub.id);
    };
    groupMeta.appendChild(refBtn);
  }

  const badge = document.createElement("span");
  badge.className = "count-badge";
  badge.textContent = String(list.length);
  groupMeta.appendChild(badge);

  if (isSub) {
    const subMenuBtn = document.createElement("button");
    subMenuBtn.className = "dots-btn";
    subMenuBtn.title = "Управление подпиской";
    subMenuBtn.innerHTML = SVG_DOTS;
    subMenuBtn.onclick = (e) => {
      e.stopPropagation();
      const items = [];
      if (sub.source_url) {
        items.push({
          label: "Обновить подписку",
          action: async () => {
            showToast(`Обновление «${sub.name || "подписки"}»...`);
            await runImport(sub.source_url, sub.id);
          },
        });
        items.push({
          label: "Копировать ссылку",
          action: () => {
            navigator.clipboard.writeText(sub.source_url);
            showToast("Ссылка подписки скопирована");
          },
        });
      }
      items.push({
        label: "Удалить подписку",
        danger: true,
        action: () => {
          config.subscriptions = (config.subscriptions || []).filter((s) => s.id !== sub.id);
          config.profiles = config.profiles.filter((p) => p.group_id !== sub.id);
          if (!config.profiles.some((p) => p.id === config.active_profile_id)) {
            config.active_profile_id = config.profiles[0]?.id || "";
          }
          persistConfig();
          renderAll();
          showToast(`Подписка «${sub.name}» удалена`);
        },
      });
      openCtxMenu(subMenuBtn, items);
    };
    groupMeta.appendChild(subMenuBtn);
  }

  header.appendChild(titleRow);
  header.appendChild(groupMeta);
  header.tabIndex = 0;
  const toggleCollapse = () => {
    if (isSub) {
      sub.collapsed = !sub.collapsed;
      persistConfig();
    } else {
      manualGroupCollapsed = !manualGroupCollapsed;
    }
    renderProfiles();
  };
  header.onclick = (e) => {
    if (e.target.closest(".dots-btn")) return;
    toggleCollapse();
  };
  header.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      if (e.target.closest(".dots-btn")) return;
      e.preventDefault();
      toggleCollapse();
    }
  };
  card.appendChild(header);

  if (!collapsed) {
    if (isSub && sub.description) {
      const desc = document.createElement("div");
      desc.className = "sub-desc";
      desc.textContent = sub.description;
      card.appendChild(desc);
    }
    const listEl = document.createElement("div");
    listEl.className = "servers-list";
    list.forEach((p, idx) => listEl.appendChild(buildServerRow(p, idx)));
    card.appendChild(listEl);
  }

  return card;
}

function renderProfiles() {
  const active = config.profiles.find((p) => p.id === config.active_profile_id);
  const activeCode = active ? getProfileCountryCode(active) : "RT";
  $("activeServerFlag").innerHTML = flagSvg(activeCode);
  $("activeServerName").textContent = active ? active.name : "Сервер не выбран";
  if (!pingChecking) updatePingChipUI(active?.id);

  const containers = [$("homeGroupsContainer"), $("profilesGroupsContainer")];
  containers.forEach((c) => {
    if (c) c.innerHTML = "";
  });

  if (config.profiles.length === 0 && (!config.subscriptions || config.subscriptions.length === 0)) {
    const empty = `<div class="group-card"><div class="empty-state">Список серверов пуст.<br/>Нажмите <b>«Добавить»</b> или <b>«Вставить»</b>, чтобы импортировать конфиг или подписку.</div></div>`;
    containers.forEach((c) => {
      if (c) c.innerHTML = empty;
    });
    return;
  }

  const subs = config.subscriptions || [];
  const manualProfiles = config.profiles.filter((p) => !p.group_id || !subs.some((s) => s.id === p.group_id));

  containers.forEach((container) => {
    if (!container) return;
    subs.forEach((sub) => {
      const subProfiles = config.profiles.filter((p) => p.group_id === sub.id);
      container.appendChild(buildGroupCard(sub, subProfiles));
    });
    if (manualProfiles.length > 0) {
      container.appendChild(buildGroupCard(null, manualProfiles));
    }
  });
}

let lastFocusedBeforeModal = null;

function isModalOpen(modalEl) {
  return modalEl && !modalEl.classList.contains("hidden") && !modalEl.classList.contains("closing");
}

function openModal(modalEl, focusEl = null) {
  if (!modalEl) return;
  lastFocusedBeforeModal = document.activeElement;
  modalEl.classList.remove("closing", "hidden");
  if (focusEl) {
    requestAnimationFrame(() => focusEl.focus());
  }
}

function closeModal(modalEl) {
  if (!modalEl || modalEl.classList.contains("hidden") || modalEl.classList.contains("closing")) return;
  const finish = () => {
    modalEl.classList.add("hidden");
    modalEl.classList.remove("closing");
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function" && document.contains(lastFocusedBeforeModal)) {
      lastFocusedBeforeModal.focus();
    }
    lastFocusedBeforeModal = null;
  };
  if (config?.animations_enabled === false) {
    finish();
    return;
  }
  modalEl.classList.add("closing");
  setTimeout(finish, 150);
}

function switchTab(tabName) {
  const targetBtn = document.querySelector(`.nav-btn[data-tab="${tabName}"]`);
  const targetTab = $(`tab-${tabName}`);
  if (!targetBtn || !targetTab) return;
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  targetBtn.classList.add("active");
  targetTab.classList.add("active");
}

function openProfileModal(profile = null) {
  editingProfileId = profile ? profile.id : null;
  const isRO = !!profile?.is_read_only;
  $("modalTitle").textContent = !profile
    ? "Новый профиль"
    : isRO
      ? "Хеши и cookies (защищённый конфиг)"
      : "Редактировать профиль";
  $("roNotice").classList.toggle("hidden", !isRO);
  $("serverFieldsBlock").classList.toggle("hidden", isRO);

  $("profName").value = profile?.name || "";
  $("profPeer").value = profile?.peer || "";
  $("profPass").value = profile?.password || "";
  $("profHashes").value = profile?.vk_hashes || "";
  $("profCookies").value = profile?.vk_cookies || "";
  openModal($("profileModal"), isRO ? $("profHashes") : $("profName"));
}

async function runImport(rawText, targetSubId = null) {
  try {
    const res = await invoke("import_configs", { input: rawText });
    const imported = res.profiles || [];
    if (imported.length === 0) {
      showToast("В конфиге нет профилей", true);
      return 0;
    }
    if (!Array.isArray(config.subscriptions)) config.subscriptions = [];
    if (res.subscription) {
      const sub = res.subscription;
      const existingIdx = targetSubId
        ? config.subscriptions.findIndex((s) => s.id === targetSubId)
        : config.subscriptions.findIndex((s) => s.source_url && s.source_url === sub.source_url);

      if (existingIdx >= 0) {
        const keepId = config.subscriptions[existingIdx].id;
        sub.id = keepId;
        sub.collapsed = config.subscriptions[existingIdx].collapsed;
        config.subscriptions[existingIdx] = sub;
        config.profiles = config.profiles.filter((p) => p.group_id !== keepId);
        imported.forEach((p) => (p.group_id = keepId));
      } else {
        config.subscriptions.push(sub);
      }
    }
    imported.forEach((p) => config.profiles.push(p));
    if (!config.active_profile_id || !config.profiles.some((p) => p.id === config.active_profile_id)) {
      config.active_profile_id = imported[0].id;
      if (imported[0].vk_auth_mode) config.vk_auth_mode = imported[0].vk_auth_mode;
      if (imported[0].workers) config.workers = imported[0].workers;
    }
    await persistConfig();
    renderAll();
    appendLog(`[ИМПОРТ] Добавлено серверов: ${imported.length}`);
    showToast(`Добавлено серверов: ${imported.length}`);
    return imported.length;
  } catch (e) {
    showToast(String(e), true);
    return 0;
  }
}

async function handlePasteImport() {
  try {
    const clip = await invoke("read_clipboard");
    if (!clip || !clip.trim()) {
      showToast("Буфер обмена пуст", true);
      return;
    }
    await runImport(clip);
  } catch (e) {
    showToast(String(e), true);
  }
}

function renderAll() {
  applyThemeAndPalette();
  renderProfiles();
  renderConnMode();
  renderAuthMode();
  $("vkCookiesInput").value = config.vk_cookies || "";
  $("systemProxyToggle").checked = !!config.system_proxy;
  $("socksPortInput").value = config.socks_port || 1080;
  $("rawPortInput").value = config.raw_port || 56003;
  $("socksPortLabel").textContent = `127.0.0.1:${config.socks_port || 1080}`;

  const tr = config.turn_transport || "tcp";
  document.querySelectorAll("#turnTransportGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === tr));
  const ob = config.obfs_mode || "audio";
  document.querySelectorAll("#obfsModeGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === ob));
  const dn = config.go_dns || "yandex";
  document.querySelectorAll("#goDnsGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === dn));
}

let pendingUpdateUrl = "";

function showUpdateBanner(info) {
  const banner = $("updateBanner");
  if (!banner) return;
  $("bannerUpdateTitle").textContent = `Доступна новая версия v${info.latest_version}`;
  $("bannerUpdateSub").textContent = info.notes
    ? info.notes.split(/\r?\n/)[0].slice(0, 80)
    : `Текущая версия: v${info.current_version}`;
  banner.classList.remove("closing", "hidden");
}

function hideUpdateBanner() {
  const banner = $("updateBanner");
  if (!banner || banner.classList.contains("hidden") || banner.classList.contains("closing")) return;
  if (config?.animations_enabled === false) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.add("closing");
  setTimeout(() => {
    banner.classList.add("hidden");
    banner.classList.remove("closing");
  }, 200);
}

async function triggerUpdateInstall() {
  if (!pendingUpdateUrl) return;
  const setBtnState = (disabled, text) => {
    if ($("installUpdateBtn")) {
      $("installUpdateBtn").disabled = disabled;
      $("installUpdateBtn").textContent = text;
    }
    if ($("bannerUpdateBtn")) {
      $("bannerUpdateBtn").disabled = disabled;
      $("bannerUpdateBtn").textContent = text;
    }
  };
  setBtnState(true, "Загрузка...");
  try {
    await invoke("download_and_run_update", { url: pendingUpdateUrl });
  } catch (e) {
    showToast(String(e), true);
    setBtnState(false, "Обновить");
    if ($("installUpdateBtn")) $("installUpdateBtn").textContent = "Установить";
  }
}

async function runUpdateCheck(silent = true) {
  try {
    const info = await invoke("check_for_updates");
    if (info.has_update && info.download_url) {
      pendingUpdateUrl = info.download_url;
      $("updateStatusText").textContent = `Доступно обновление: v${info.latest_version} (текущая v${info.current_version})`;
      $("updateNotesText").textContent = info.notes || "Нажмите «Установить» для загрузки.";
      $("installUpdateBtn").classList.remove("hidden");
      showUpdateBanner(info);
    } else {
      pendingUpdateUrl = "";
      $("updateStatusText").textContent = `Установлена актуальная версия v${info.current_version}`;
      $("installUpdateBtn").classList.add("hidden");
      hideUpdateBanner();
      if (!silent) showToast("Установлена последняя версия");
    }
  } catch (e) {
    if (!silent) showToast(String(e), true);
  }
}

async function init() {
  config = await invoke("load_config");
  const st = await invoke("get_status");
  updateStatusUI(st.state, st.is_admin);
  renderAll();

  await listen("core-log", (e) => appendLog(e.payload));
  await listen("core-status", (e) => updateStatusUI(e.payload));

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  document.querySelectorAll("#connModeGroup .mode-pill").forEach((btn) => {
    btn.onclick = () => {
      const val = btn.dataset.conn;
      if (val === "socks") {
        config.connection_mode = "socks";
        config.tunnel_protocol = "wg";
      } else if (val === "wintun-raw") {
        config.connection_mode = "wintun";
        config.tunnel_protocol = "raw";
      } else {
        config.connection_mode = "wintun";
        config.tunnel_protocol = "wg";
      }
      renderConnMode();
      persistConfig();
    };
  });

  $("elevateBtn").onclick = async () => {
    try {
      await persistConfig();
      await invoke("relaunch_as_admin");
    } catch (e) {
      showToast(String(e), true);
    }
  };

  document.querySelectorAll("#authModeGroup .seg-mini").forEach((btn) => {
    btn.onclick = () => {
      config.vk_auth_mode = btn.dataset.mode;
      renderAuthMode();
      persistConfig();
    };
  });

  document.querySelectorAll("#themeModeGroup .seg-mini").forEach((btn) => {
    btn.onclick = () => {
      config.theme_mode = btn.dataset.theme;
      applyThemeAndPalette();
      persistConfig();
    };
  });

  document.querySelectorAll("#paletteGroup .swatch").forEach((btn) => {
    btn.onclick = () => {
      config.accent_palette = btn.dataset.palette;
      applyThemeAndPalette();
      persistConfig();
    };
  });

  $("animationsToggle").onchange = (e) => {
    config.animations_enabled = e.target.checked;
    applyThemeAndPalette();
    persistConfig();
  };

  $("detailedLogsToggle").onchange = (e) => {
    config.detailed_logs = e.target.checked;
    renderLogsView();
    persistConfig();
  };

  $("workersSlider").oninput = (e) => {
    config.workers = Number(e.target.value);
    $("workersBadge").textContent = `${config.workers} потоков`;
  };
  $("workersSlider").onchange = () => {
    renderWorkers();
    persistConfig();
  };

  $("loadCookiesTxtBtn").onclick = () => $("cookiesFileInput").click();
  $("cookiesFileInput").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      const txt = (await file.text()).trim();
      if (txt) {
        config.vk_cookies = txt;
        $("vkCookiesInput").value = txt;
        persistConfig();
        showToast(`Cookies загружены из ${file.name}`);
      }
    }
  };
  $("profLoadCookiesTxtBtn").onclick = () => $("profCookiesFileInput").click();
  $("profCookiesFileInput").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      const txt = (await file.text()).trim();
      if (txt) {
        $("profCookies").value = txt;
        showToast(`Cookies загружены из ${file.name}`);
      }
    }
  };

  $("vkCookiesInput").oninput = (e) => {
    config.vk_cookies = e.target.value;
    persistConfig();
  };
  $("systemProxyToggle").onchange = (e) => {
    config.system_proxy = e.target.checked;
    persistConfig();
  };

  $("socksPortInput").onchange = (e) => {
    config.socks_port = Math.max(1024, Math.min(65535, Number(e.target.value) || 1080));
    $("socksPortLabel").textContent = `127.0.0.1:${config.socks_port}`;
    persistConfig();
  };
  $("rawPortInput").onchange = (e) => {
    config.raw_port = Math.max(1, Math.min(65535, Number(e.target.value) || 56003));
    persistConfig();
  };
  document.querySelectorAll("#turnTransportGroup .seg-mini").forEach((b) => {
    b.onclick = () => {
      config.turn_transport = b.dataset.val;
      renderAll();
      persistConfig();
    };
  });
  document.querySelectorAll("#obfsModeGroup .seg-mini").forEach((b) => {
    b.onclick = () => {
      config.obfs_mode = b.dataset.val;
      renderAll();
      persistConfig();
    };
  });
  document.querySelectorAll("#goDnsGroup .seg-mini").forEach((b) => {
    b.onclick = () => {
      config.go_dns = b.dataset.val;
      renderAll();
      persistConfig();
    };
  });

  $("powerBtn").onclick = async () => {
    if (isTunnelSwitching) return;
    const leftSec = getCooldownRemainingSec();
    if (leftSec > 0) {
      showToast(`Подождите ${leftSec} сек.`, false);
      return;
    }
    if (tunnelState === "disconnected") {
      startTunnelCooldown();
      try {
        await startTunnelFresh();
      } catch (err) {
        appendLog(`[ОШИБКА] ${err}`);
        showToast(String(err), true);
      }
    } else {
      startTunnelCooldown();
      clearAuthErrorBanner();
      const st = await invoke("stop_tunnel");
      updateStatusUI(st.state, st.is_admin);
    }
  };

  $("homeAddBtn").onclick = () => openProfileModal(null);
  $("addProfileBtn").onclick = () => openProfileModal(null);
  $("homePasteBtn").onclick = handlePasteImport;
  $("pasteImportBtn").onclick = handlePasteImport;
  const openImportModal = () => {
    $("importTextInput").value = "";
    $("importFileInput").value = "";
    $("pickFileName").textContent = "Выбрать файл (.txt / .json)";
    openModal($("importModal"), $("importTextInput"));
  };
  $("homeLinkBtn").onclick = openImportModal;
  $("linkImportBtn").onclick = openImportModal;

  $("pickFileBtn").onclick = () => $("importFileInput").click();

  $("cancelProfileBtn").onclick = () => closeModal($("profileModal"));
  $("profileModal").addEventListener("click", (e) => {
    if (e.target === $("profileModal")) closeModal($("profileModal"));
  });
  $("saveProfileBtn").onclick = () => {
    const existing = editingProfileId
      ? config.profiles.find((p) => p.id === editingProfileId)
      : null;
    const isRO = !!existing?.is_read_only;

    const vk_hashes = $("profHashes").value.trim();
    const vk_cookies = $("profCookies").value.trim();

    if (isRO && existing) {
      existing.vk_hashes = vk_hashes;
      existing.vk_cookies = vk_cookies;
    } else {
      const name = $("profName").value.trim() || "Сервер";
      const peer = $("profPeer").value.trim();
      const password = $("profPass").value.trim();
      if (!peer || !password) {
        showToast("Укажите адрес сервера (IP:Порт) и пароль", true);
        return;
      }
      if (existing) {
        if (existing.peer !== peer) existing.country_code = "";
        existing.name = name;
        existing.peer = peer;
        existing.password = password;
        existing.vk_hashes = vk_hashes;
        existing.vk_cookies = vk_cookies;
      } else {
        const id = "prof-" + Date.now();
        config.profiles.push({
          id,
          name,
          peer,
          password,
          vk_hashes,
          vk_cookies,
          vk_auth_mode: config.vk_auth_mode,
          workers: config.workers,
          is_read_only: false,
          country_code: "",
          group_id: "",
        });
        config.active_profile_id = id;
      }
    }
    closeModal($("profileModal"));
    persistConfig();
    renderAll();
  };

  $("cancelImportBtn").onclick = () => closeModal($("importModal"));
  $("importModal").addEventListener("click", (e) => {
    if (e.target === $("importModal")) closeModal($("importModal"));
  });
  $("importFileInput").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      $("pickFileName").textContent = file.name;
      $("importTextInput").value = await file.text();
    }
  };
  $("confirmImportBtn").onclick = async () => {
    const text = $("importTextInput").value.trim();
    if (!text) return;
    const count = await runImport(text);
    if (count > 0) closeModal($("importModal"));
  };

  $("openLogsDirBtn").onclick = async () => {
    try {
      const p = await invoke("open_logs_dir");
      showToast(`Лог: ${p}`);
    } catch (e) {
      showToast(String(e), true);
    }
  };
  $("copyLogsBtn").onclick = () => {
    navigator.clipboard.writeText(logBuffer.join("\n"));
    showToast("Логи скопированы");
  };
  $("clearLogsBtn").onclick = () => {
    logBuffer = [];
    renderLogsView();
  };

  const appWin = window.__TAURI__?.window?.getCurrentWindow?.();
  if (appWin) {
    const syncMaxState = async () => {
      try {
        const maxed = await appWin.isMaximized();
        $("appFrame")?.classList.toggle("is-maximized", !!maxed);
      } catch {}
    };
    $("winMinBtn").onclick = () => appWin.minimize();
    $("winMaxBtn").onclick = async () => {
      await appWin.toggleMaximize();
      syncMaxState();
    };
    $("winCloseBtn").onclick = () => appWin.close();
    document.querySelector(".titlebar")?.addEventListener("dblclick", async (e) => {
      if (e.target.closest(".win-btn")) return;
      await appWin.toggleMaximize();
      syncMaxState();
    });
    window.addEventListener("resize", syncMaxState);
    syncMaxState();
  }

  const toggleSidebar = () => {
    const next = !document.body.classList.contains("sidebar-collapsed");
    document.body.classList.toggle("sidebar-collapsed", next);
    localStorage.setItem("sidebar_collapsed", next ? "1" : "0");
  };
  $("sidebarToggleBtn").onclick = toggleSidebar;

  $("pingBtn").onclick = () => {
    const active = config?.profiles?.find((p) => p.id === config.active_profile_id);
    pingProfile(active, true);
  };

  $("checkUpdatesBtn").onclick = () => runUpdateCheck(false);
  $("installUpdateBtn").onclick = triggerUpdateInstall;
  $("bannerUpdateBtn").onclick = triggerUpdateInstall;
  $("bannerDismissBtn").onclick = hideUpdateBanner;

  document.addEventListener("keydown", (e) => {
    const activeEl = document.activeElement;
    const tag = activeEl?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const ctxOpen = !$("ctxMenu").classList.contains("hidden");
    const profOpen = isModalOpen($("profileModal"));
    const impOpen = isModalOpen($("importModal"));

    if (e.key === "Escape") {
      if (ctxOpen) {
        e.preventDefault();
        closeCtxMenu();
        return;
      }
      if (profOpen) {
        e.preventDefault();
        closeModal($("profileModal"));
        return;
      }
      if (impOpen) {
        e.preventDefault();
        closeModal($("importModal"));
        return;
      }
      if (isTyping && typeof activeEl.blur === "function") {
        activeEl.blur();
      }
      return;
    }

    if (profOpen) {
      if (e.key === "Enter" && tag === "INPUT") {
        e.preventDefault();
        $("saveProfileBtn").click();
      }
      return;
    }

    if (impOpen) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        $("confirmImportBtn").click();
      }
      return;
    }

    const tabMap = { "1": "connect", "2": "profiles", "3": "logs", "4": "settings" };
    if (tabMap[e.key] && (e.ctrlKey || e.metaKey || (!isTyping && !e.altKey))) {
      e.preventDefault();
      switchTab(tabMap[e.key]);
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "b") {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (k === "n") {
        e.preventDefault();
        openProfileModal(null);
        return;
      }
      if (k === "i") {
        e.preventDefault();
        openImportModal();
        return;
      }
      if (k === "v" && !isTyping) {
        const activeTab = document.querySelector(".tab.active")?.id;
        if (activeTab === "tab-connect" || activeTab === "tab-profiles") {
          e.preventDefault();
          handlePasteImport();
        }
        return;
      }
    }

    if (isTyping) return;

    if ((e.key === "p" || e.key === "P" || e.key === "з" || e.key === "З") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      $("pingBtn")?.click();
      return;
    }

    if (e.key === " " || e.code === "Space") {
      const isInteractive =
        tag === "BUTTON" ||
        tag === "A" ||
        activeEl?.classList?.contains("server-row") ||
        activeEl?.classList?.contains("group-header");
      if (!isInteractive) {
        e.preventDefault();
        $("powerBtn").click();
      }
      return;
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const activeTabEl = document.querySelector(".tab.active");
      if (!activeTabEl || (activeTabEl.id !== "tab-connect" && activeTabEl.id !== "tab-profiles")) return;
      const rows = Array.from(activeTabEl.querySelectorAll(".server-row"));
      if (rows.length === 0) return;
      e.preventDefault();
      const idx = rows.indexOf(activeEl);
      let nextIdx = 0;
      if (idx === -1) {
        nextIdx = e.key === "ArrowDown" ? 0 : rows.length - 1;
      } else {
        nextIdx = e.key === "ArrowDown" ? (idx + 1) % rows.length : (idx - 1 + rows.length) % rows.length;
      }
      rows[nextIdx].focus();
      rows[nextIdx].scrollIntoView({ block: "nearest", behavior: config?.animations_enabled === false ? "auto" : "smooth" });
    }
  });

  runUpdateCheck(true);
}

init();
