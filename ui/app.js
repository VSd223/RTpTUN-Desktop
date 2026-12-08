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
const SVG_EDIT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
const SVG_DEL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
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

const geoPending = new Set();

function ensureGeoIp(p) {
  if (!p || !p.peer || p.country_code || geoPending.has(p.id)) return;
  geoPending.add(p.id);
  invoke("resolve_geoip", { peer: p.peer })
    .then((cc) => {
      if (cc && cc !== "RT") {
        p.country_code = cc;
        persistConfig();
        renderProfiles();
      }
    })
    .catch(() => {})
    .finally(() => geoPending.delete(p.id));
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
  document.body.className = `theme-${theme} palette-${palette}${config.animations_enabled === false ? " no-anim" : ""}`;

  document.querySelectorAll("#themeModeGroup .seg-mini").forEach((b) => {
    b.classList.toggle("active", b.dataset.theme === theme);
  });
  document.querySelectorAll("#paletteGroup .swatch").forEach((b) => {
    b.classList.toggle("active", b.dataset.palette === palette);
  });
  $("animationsToggle").checked = config.animations_enabled !== false;
  $("detailedLogsToggle").checked = !!config.detailed_logs;
}

function setPipeStep(id, state, sub) {
  const el = $(id);
  const subEl = $(`${id}-sub`);
  if (!el || !subEl) return;
  el.className = `pipe-step ${state}`;
  subEl.textContent = sub;
}

function resetPipeline() {
  setPipeStep("pipe-vk", "", "Ожидание");
  setPipeStep("pipe-turn", "", "Ожидание");
  setPipeStep("pipe-dtls", "", "Ожидание");
  setPipeStep("pipe-tun", "", "Отключено");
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
  if (line.includes("[DTLS] Соединение установлено")) {
    setPipeStep("pipe-dtls", "ok", "Шифрование OK");
  }
  if (line.includes("[TUN] Wintun поднят") || line.includes("SOCKS5") || line.includes("Userspace WireGuard up")) {
    setPipeStep("pipe-tun", "ok", "Активен");
  }
  if (line.includes("486") || line.includes("Ошибка Wintun")) {
    setPipeStep("pipe-turn", "err", "Квота / Ошибка");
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
  renderLogsView();
}

function updateStatusUI(state, adminFlag) {
  tunnelState = state;
  if (typeof adminFlag === "boolean") isAdmin = adminFlag;

  const pill = $("sidebarStatus");
  const pillText = $("sidebarStatusText");
  const btn = $("powerBtn");
  const wrap = btn.parentElement;

  pill.className = `status-pill ${state}`;
  btn.className = `power-circle ${state}`;
  wrap.classList.toggle("is-connected", state === "connected");
  $("activeServerCheck").classList.toggle("hidden", state !== "connected");

  if (state === "connected") {
    pillText.textContent = "Подключено";
    startTimer();
  } else if (state === "connecting") {
    pillText.textContent = "Подключение...";
    setPipeStep("pipe-vk", "active", "Старт...");
  } else {
    pillText.textContent = "Отключено";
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
}

function renderConnMode() {
  if (!config) return;
  const isWintun = config.connection_mode !== "socks";
  document.querySelectorAll("#connModeGroup .mode-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.conn === (isWintun ? "wintun" : "socks"));
  });
  $("tunAdminBanner").classList.toggle("hidden", !isWintun || isAdmin);
  $("socksOptionsRow").classList.toggle("hidden", isWintun);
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

function buildServerRow(p) {
  const isActive = p.id === config.active_profile_id;
  const row = document.createElement("div");
  row.className = `server-row ${isActive ? "active" : ""}`;
  const code = getProfileCountryCode(p);
  const authTag = (p.vk_auth_mode || config.vk_auth_mode || "teams").toUpperCase();
  const lockTag = p.is_read_only ? `<span class="tag-lock">${SVG_LOCK}</span>` : "";

  row.innerHTML = `
    <div class="server-left">
      <span class="flag-box" title="${code}">${flagSvg(code)}</span>
      <div class="server-info">
        <div class="server-title">${p.name || "Без названия"}</div>
        <div class="server-tags">
          <span class="tag-proto">RTpTUN</span>
          <span class="tag-auth">· ${authTag} · ${p.workers || config.workers} ПОТОКОВ</span>
          ${lockTag}
        </div>
      </div>
    </div>
    <div class="server-right">
      ${isActive ? `<span class="status-tag">Выбран</span>` : ""}
      <button class="dots-btn edit-btn" title="Изменить">${SVG_EDIT}</button>
      <button class="dots-btn del-btn" title="Удалить">${SVG_DEL}</button>
    </div>
  `;

  row.onclick = (e) => {
    if (e.target.closest(".dots-btn")) return;
    config.active_profile_id = p.id;
    if (p.vk_auth_mode) config.vk_auth_mode = p.vk_auth_mode;
    if (p.workers) config.workers = p.workers;
    persistConfig();
    renderAll();
  };
  row.querySelector(".edit-btn").onclick = () => openProfileModal(p);
  row.querySelector(".del-btn").onclick = () => {
    config.profiles = config.profiles.filter((x) => x.id !== p.id);
    if (config.active_profile_id === p.id) {
      config.active_profile_id = config.profiles[0]?.id || "";
    }
    persistConfig();
    renderAll();
  };
  return row;
}

function renderProfiles() {
  const active = config.profiles.find((p) => p.id === config.active_profile_id);
  const activeCode = active ? getProfileCountryCode(active) : "RT";
  $("activeServerFlag").innerHTML = flagSvg(activeCode);
  $("activeServerName").textContent = active ? active.name : "Сервер не выбран";

  $("homeCountBadge").textContent = config.profiles.length;
  $("profilesCountBadge").textContent = config.profiles.length;

  const homeList = $("homeServersList");
  const fullList = $("profilesList");
  homeList.innerHTML = "";
  fullList.innerHTML = "";

  if (config.profiles.length === 0) {
    const empty = `<div class="empty-state">Список серверов пуст.<br/>Нажмите <b>«Добавить»</b> или <b>«Вставить»</b>, чтобы импортировать конфиг.</div>`;
    homeList.innerHTML = empty;
    fullList.innerHTML = empty;
    return;
  }

  config.profiles.forEach((p) => {
    homeList.appendChild(buildServerRow(p));
    fullList.appendChild(buildServerRow(p));
  });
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
  $("profileModal").classList.remove("hidden");
}

async function runImport(rawText) {
  try {
    const imported = await invoke("import_configs", { input: rawText });
    imported.forEach((p) => config.profiles.push(p));
    config.active_profile_id = imported[0].id;
    if (imported[0].vk_auth_mode) config.vk_auth_mode = imported[0].vk_auth_mode;
    if (imported[0].workers) config.workers = imported[0].workers;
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
  $("socksPortLabel").textContent = `127.0.0.1:${config.socks_port || 1080}`;

  const tr = config.turn_transport || "tcp";
  document.querySelectorAll("#turnTransportGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === tr));
  const ob = config.obfs_mode || "audio";
  document.querySelectorAll("#obfsModeGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === ob));
  const dn = config.go_dns || "yandex";
  document.querySelectorAll("#goDnsGroup .seg-mini").forEach((b) => b.classList.toggle("active", b.dataset.val === dn));
}

let pendingUpdateUrl = "";

async function runUpdateCheck(silent = true) {
  try {
    const info = await invoke("check_for_updates");
    if (info.has_update && info.download_url) {
      pendingUpdateUrl = info.download_url;
      $("updateStatusText").textContent = `Доступно обновление: v${info.latest_version} (текущая v${info.current_version})`;
      $("updateNotesText").textContent = info.notes || "Нажмите «Установить» для загрузки.";
      $("installUpdateBtn").classList.remove("hidden");
      showToast(`Доступно обновление v${info.latest_version}`);
    } else {
      pendingUpdateUrl = "";
      $("updateStatusText").textContent = `Установлена актуальная версия v${info.current_version}`;
      $("installUpdateBtn").classList.add("hidden");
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
    btn.onclick = () => {
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");
    };
  });

  document.querySelectorAll("#connModeGroup .mode-pill").forEach((btn) => {
    btn.onclick = () => {
      config.connection_mode = btn.dataset.conn;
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
    if (tunnelState === "disconnected") {
      try {
        await persistConfig();
        const st = await invoke("start_tunnel", { config });
        updateStatusUI(st.state, st.is_admin);
      } catch (err) {
        appendLog(`[ОШИБКА] ${err}`);
        showToast(String(err), true);
      }
    } else {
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
    $("importModal").classList.remove("hidden");
  };
  $("homeLinkBtn").onclick = openImportModal;
  $("linkImportBtn").onclick = openImportModal;

  $("pickFileBtn").onclick = () => $("importFileInput").click();

  $("cancelProfileBtn").onclick = () => $("profileModal").classList.add("hidden");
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
        });
        config.active_profile_id = id;
      }
    }
    $("profileModal").classList.add("hidden");
    persistConfig();
    renderAll();
  };

  $("cancelImportBtn").onclick = () => $("importModal").classList.add("hidden");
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
    if (count > 0) $("importModal").classList.add("hidden");
  };

  $("copyLogsBtn").onclick = () => {
    navigator.clipboard.writeText(logBuffer.join("\n"));
    showToast("Логи скопированы");
  };
  $("clearLogsBtn").onclick = () => {
    logBuffer = [];
    renderLogsView();
  };

  $("checkUpdatesBtn").onclick = () => runUpdateCheck(false);
  $("installUpdateBtn").onclick = async () => {
    if (!pendingUpdateUrl) return;
    $("installUpdateBtn").disabled = true;
    $("installUpdateBtn").textContent = "Загрузка...";
    try {
      await invoke("download_and_run_update", { url: pendingUpdateUrl });
    } catch (e) {
      showToast(String(e), true);
      $("installUpdateBtn").disabled = false;
      $("installUpdateBtn").textContent = "Установить";
    }
  };

  runUpdateCheck(true);
}

init();
