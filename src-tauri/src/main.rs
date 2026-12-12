#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod importer;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub peer: String,
    pub password: String,
    pub vk_hashes: String,
    pub vk_auth_mode: String,
    pub workers: u32,
    pub vk_cookies: String,
    pub is_read_only: bool,
    pub country_code: String,
    pub group_id: String,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            peer: String::new(),
            password: String::new(),
            vk_hashes: String::new(),
            vk_auth_mode: "teams".into(),
            workers: 18,
            vk_cookies: String::new(),
            is_read_only: false,
            country_code: String::new(),
            group_id: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct SubscriptionInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub traffic_used_mb: f64,
    pub traffic_limit_mb: f64,
    pub updated_at: String,
    pub source_url: String,
    pub collapsed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub profiles: Vec<Profile>,
    pub active_profile_id: String,
    pub subscription: Option<SubscriptionInfo>,
    pub subscriptions: Vec<SubscriptionInfo>,
    pub connection_mode: String, // "wintun" | "socks"
    pub tunnel_protocol: String, // "wg" | "raw"
    pub raw_port: u16,
    pub vk_auth_mode: String,
    pub workers: u32,
    pub vk_hashes: String,
    pub vk_cookies: String,
    pub socks_port: u16,
    pub turn_transport: String,
    pub obfs_mode: String,
    pub go_dns: String,
    pub system_proxy: bool,
    pub theme_mode: String,
    pub accent_palette: String,
    pub detailed_logs: bool,
    pub animations_enabled: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            active_profile_id: String::new(),
            subscription: None,
            subscriptions: Vec::new(),
            connection_mode: "wintun".into(),
            tunnel_protocol: "raw".into(),
            raw_port: 56003,
            vk_auth_mode: "teams".into(),
            workers: 18,
            vk_hashes: String::new(),
            vk_cookies: String::new(),
            socks_port: 1080,
            turn_transport: "tcp".into(),
            obfs_mode: "audio".into(),
            go_dns: "yandex".into(),
            system_proxy: false,
            theme_mode: "dark".into(),
            accent_palette: "indigo".into(),
            detailed_logs: false,
            animations_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TunnelStatus {
    pub state: String, // "disconnected" | "connecting" | "connected"
    pub pid: Option<u32>,
    pub is_admin: bool,
}

struct CoreProcess {
    child: Child,
    stdin: Option<ChildStdin>,
}

struct AppState {
    core: Arc<Mutex<Option<CoreProcess>>>,
    status: Arc<Mutex<String>>,
    proxy_enabled_by_app: Arc<Mutex<bool>>,
    geoip_cache: Arc<Mutex<HashMap<String, String>>>,
}

fn config_path() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("RTpTUN-Desktop").join("config.json")
}

fn log_file_path() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("RTpTUN-Desktop").join("rtptun.log")
}

#[cfg(target_os = "windows")]
fn is_process_elevated() -> bool {
    let out = Command::new("net")
        .args(["session"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    matches!(out, Ok(o) if o.status.success())
}

#[cfg(not(target_os = "windows"))]
fn is_process_elevated() -> bool {
    true
}

fn core_binary_triple_name() -> &'static str {
    #[cfg(target_arch = "x86")]
    {
        "rtptun-core-i686-pc-windows-msvc.exe"
    }
    #[cfg(target_arch = "x86_64")]
    {
        "rtptun-core-x86_64-pc-windows-msvc.exe"
    }
    #[cfg(target_arch = "aarch64")]
    {
        "rtptun-core-aarch64-pc-windows-msvc.exe"
    }
    #[cfg(not(any(target_arch = "x86", target_arch = "x86_64", target_arch = "aarch64")))]
    {
        "rtptun-core.exe"
    }
}

fn find_core_binary() -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe()
        .map_err(|e| format!("Не удалось определить путь к exe: {e}"))?
        .parent()
        .ok_or_else(|| "Не найден каталог exe".to_string())?
        .to_path_buf();

    let triple_name = core_binary_triple_name();
    let candidates = [
        exe_dir.join("rtptun-core.exe"),
        exe_dir.join(triple_name),
        exe_dir.join("binaries").join(triple_name),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(triple_name),
    ];

    for c in candidates {
        if c.exists() {
            return Ok(c);
        }
    }

    Err("Не найден rtptun-core.exe (соберите go_core в src-tauri/binaries/)".into())
}

#[cfg(target_os = "windows")]
fn apply_windows_proxy(enable: bool, port: u16) -> Result<(), String> {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
    if enable {
        let proxy_val = format!("socks=127.0.0.1:{port}");
        Command::new("reg")
            .args(["add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("reg ProxyEnable: {e}"))?;
        Command::new("reg")
            .args(["add", key, "/v", "ProxyServer", "/t", "REG_SZ", "/d", &proxy_val, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("reg ProxyServer: {e}"))?;
    } else {
        Command::new("reg")
            .args(["add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "0", "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("reg ProxyEnable 0: {e}"))?;
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn apply_windows_proxy(_enable: bool, _port: u16) -> Result<(), String> {
    Ok(())
}

fn stop_core_inner(state: &AppState) {
    if let Ok(mut guard) = state.core.lock() {
        if let Some(mut proc) = guard.take() {
            if let Some(mut stdin) = proc.stdin.take() {
                let _ = stdin.write_all(b"STOP\n");
                let _ = stdin.flush();
            }
            for _ in 0..12 {
                if let Ok(Some(_)) = proc.child.try_wait() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = proc.child.kill();
            let _ = proc.child.wait();
        }
    }
    if let Ok(mut st) = state.status.lock() {
        *st = "disconnected".into();
    }
    if let Ok(mut px) = state.proxy_enabled_by_app.lock() {
        if *px {
            let _ = apply_windows_proxy(false, 0);
            *px = false;
        }
    }
}

#[tauri::command]
fn load_config() -> Result<AppConfig, String> {
    let path = config_path();
    if !path.exists() {
        return Ok(AppConfig::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Ошибка чтения config.json: {e}"))?;
    let mut cfg = serde_json::from_str::<AppConfig>(&raw)
        .map_err(|e| format!("Ошибка разбора config.json: {e}"))?;
    // Удаляем старый пустой профиль-заглушку, если остался от предыдущей версии
    cfg.profiles.retain(|p| !(p.id == "default" && p.peer.trim().is_empty()));
    if !cfg.profiles.iter().any(|p| p.id == cfg.active_profile_id) {
        cfg.active_profile_id = cfg
            .profiles
            .first()
            .map(|p| p.id.clone())
            .unwrap_or_default();
    }
    // Миграция старой одиночной подписки в массив subscriptions
    if let Some(mut old_sub) = cfg.subscription.take() {
        if old_sub.id.is_empty() {
            old_sub.id = "sub-legacy".into();
        }
        for p in &mut cfg.profiles {
            if p.is_read_only && p.group_id.is_empty() {
                p.group_id = old_sub.id.clone();
            }
        }
        if !cfg.subscriptions.iter().any(|s| s.id == old_sub.id) {
            cfg.subscriptions.push(old_sub);
        }
    }
    Ok(cfg)
}

#[tauri::command]
fn save_config(config: AppConfig) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Не удалось создать папку настроек: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Ошибка сериализации настроек: {e}"))?;
    fs::write(&path, json).map_err(|e| format!("Ошибка записи config.json: {e}"))
}

#[tauri::command]
async fn import_configs(input: String) -> Result<importer::ImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || importer::import_from_input(&input))
        .await
        .map_err(|e| format!("task error: {e}"))?
}

#[tauri::command]
async fn read_clipboard() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            let out = Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("clipboard: {e}"))?;
            if out.status.success() {
                return Ok(String::from_utf8_lossy(&out.stdout).to_string());
            }
        }
        Ok(String::new())
    })
    .await
    .map_err(|e| format!("task error: {e}"))?
}

#[tauri::command]
fn open_logs_dir() -> Result<String, String> {
    let path = log_file_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
        #[cfg(target_os = "windows")]
        {
            let _ = Command::new("explorer")
                .arg(parent)
                .spawn();
        }
        return Ok(path.to_string_lossy().to_string());
    }
    Err("Путь к логам не найден".into())
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub download_url: String,
    pub notes: String,
}

fn parse_semver_tuple(v: &str) -> (u32, u32, u32) {
    let clean = v.trim().trim_start_matches('v').trim_start_matches('V');
    let mut parts = clean.split('.').map(|s| s.split('-').next().unwrap_or("0").parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

#[tauri::command]
async fn check_for_updates() -> Result<UpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let current = env!("CARGO_PKG_VERSION").to_string();
        let url = "https://api.github.com/repos/VSd223/RTpTUN-Desktop/releases/latest";
        let mut cmd = Command::new("curl.exe");
        cmd.args(["-fsSL", "-H", "User-Agent: RTpTUN-Desktop", "--max-time", "8", url]);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().map_err(|e| format!("curl: {e}"))?;
        if !out.status.success() {
            return Ok(UpdateInfo {
                current_version: current.clone(),
                latest_version: current,
                has_update: false,
                download_url: String::new(),
                notes: "Релизы пока не найдены".into(),
            });
        }
        let val: serde_json::Value = serde_json::from_slice(&out.stdout)
            .map_err(|e| format!("Ошибка разбора ответа GitHub: {e}"))?;
        let tag = val
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or(&current)
            .trim_start_matches('v')
            .to_string();
        let notes = val
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(300)
            .collect::<String>();

        let mut download_url = String::new();
        let mut fallback_url = String::new();
        if let Some(assets) = val.get("assets").and_then(|a| a.as_array()) {
            for a in assets {
                let name = a.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let lower = name.to_ascii_lowercase();
                let dl = a.get("browser_download_url").and_then(|u| u.as_str()).unwrap_or("");
                if dl.is_empty() || !lower.ends_with(".exe") {
                    continue;
                }
                let is_setup = lower.ends_with("-setup.exe");
                let matches_arch = if cfg!(target_arch = "x86") {
                    (lower.contains("_x86") || lower.contains("-x86") || lower.contains("i686") || lower.contains("32bit"))
                        && !lower.contains("x86_64")
                } else if cfg!(target_arch = "aarch64") {
                    lower.contains("arm64") || lower.contains("aarch64")
                } else {
                    lower.contains("x64") || lower.contains("x86_64") || lower.contains("64bit")
                };

                if matches_arch && is_setup {
                    download_url = dl.to_string();
                    break;
                }
                if is_setup && fallback_url.is_empty() {
                    fallback_url = dl.to_string();
                } else if fallback_url.is_empty() {
                    fallback_url = dl.to_string();
                }
            }
        }
        if download_url.is_empty() {
            download_url = fallback_url;
        }

        let has_update = parse_semver_tuple(&tag) > parse_semver_tuple(&current);
        Ok(UpdateInfo {
            current_version: current,
            latest_version: tag,
            has_update,
            download_url,
            notes,
        })
    })
    .await
    .map_err(|e| format!("task error: {e}"))?
}

#[tauri::command]
fn download_and_run_update(
    app: AppHandle,
    state: State<AppState>,
    url: String,
) -> Result<(), String> {
    if !url.starts_with("https://github.com/") && !url.starts_with("https://objects.githubusercontent.com/") {
        return Err("Недопустимый URL обновления".into());
    }
    let setup_path = std::env::temp_dir().join("RTpTUN-Desktop-Setup.exe");
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-fsSL",
        "-L",
        "--max-time",
        "120",
        "-o",
        &setup_path.to_string_lossy(),
        &url,
    ]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("Ошибка скачивания: {e}"))?;
    if !out.status.success() {
        return Err("Не удалось скачать установщик обновления".into());
    }
    stop_core_inner(&state);
    Command::new(&setup_path)
        .spawn()
        .map_err(|e| format!("Не удалось запустить установщик: {e}"))?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn resolve_geoip(state: State<'_, AppState>, peer: String) -> Result<String, String> {
    let host = peer
        .trim()
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if host.is_empty() {
        return Ok("RT".into());
    }
    if let Ok(cache) = state.geoip_cache.lock() {
        if let Some(code) = cache.get(&host) {
            return Ok(code.clone());
        }
    }
    let cache_arc = state.geoip_cache.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let url = format!("http://ip-api.com/json/{host}?fields=countryCode");
        let mut cmd = Command::new("curl.exe");
        cmd.args(["-fsSL", "--max-time", "4", &url]);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    if let Some(code) = v.get("countryCode").and_then(|c| c.as_str()) {
                        let cc = code.trim().to_uppercase();
                        if cc.len() == 2 {
                            if let Ok(mut cache) = cache_arc.lock() {
                                cache.insert(host, cc.clone());
                            }
                            return Ok(cc);
                        }
                    }
                }
            }
        }
        Ok("RT".into())
    })
    .await
    .map_err(|e| format!("task error: {e}"))?
}

fn extract_host_from_peer(peer: &str) -> String {
    let trimmed = peer.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((host, _)) = rest.split_once(']') {
            return host.trim().to_string();
        }
    }
    trimmed
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

fn parse_ping_ms(output: &str) -> Option<u64> {
    let lower = output.to_lowercase();
    for marker in ["<1ms", "<1мс", "<1 ms", "<1 мс"] {
        if lower.contains(marker) {
            return Some(1);
        }
    }
    for token in lower.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '=');
        if let Some((_, val_part)) = cleaned.split_once('=') {
            let digits: String = val_part.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !digits.is_empty() && (val_part.ends_with("ms") || val_part.ends_with("мс")) {
                if let Ok(ms) = digits.parse::<u64>() {
                    return Some(ms.max(1));
                }
            }
        }
    }
    None
}

#[tauri::command]
async fn ping_server(peer: String) -> Result<u64, String> {
    let peer_clean = peer.trim().to_string();
    let host = extract_host_from_peer(&peer_clean);
    if host.is_empty() {
        return Err("Адрес сервера не указан".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        use std::net::{TcpStream, ToSocketAddrs};
        use std::time::{Duration, Instant};

        #[cfg(target_os = "windows")]
        {
            let start = Instant::now();
            let mut cmd = Command::new("ping.exe");
            cmd.args(["-n", "1", "-w", "2500", &host]);
            cmd.creation_flags(CREATE_NO_WINDOW);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    if let Some(ms) = parse_ping_ms(&stdout) {
                        return Ok(ms);
                    }
                    return Ok((start.elapsed().as_millis() as u64).max(1));
                }
            }
        }

        if peer_clean.contains(':') {
            if let Ok(addrs) = peer_clean.to_socket_addrs() {
                for addr in addrs {
                    let start = Instant::now();
                    if TcpStream::connect_timeout(&addr, Duration::from_millis(2500)).is_ok() {
                        return Ok((start.elapsed().as_millis() as u64).max(1));
                    }
                }
            }
        }

        Err("Сервер не отвечает".into())
    })
    .await
    .map_err(|e| format!("task error: {e}"))?
}

#[tauri::command]
fn get_status(state: State<AppState>) -> TunnelStatus {
    let st = state
        .status
        .lock()
        .map(|s| s.clone())
        .unwrap_or_else(|_| "disconnected".into());
    let pid = state
        .core
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|p| p.child.id()));
    TunnelStatus {
        state: st,
        pid,
        is_admin: is_process_elevated(),
    }
}

#[tauri::command]
fn relaunch_as_admin(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    stop_core_inner(&state);
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    #[cfg(target_os = "windows")]
    {
        let cmd_arg = format!("Start-Process -FilePath '{}' -Verb RunAs", exe.display());
        Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &cmd_arg])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Не удалось перезапустить от имени администратора: {e}"))?;
        app.exit(0);
    }
    Ok(())
}

#[tauri::command]
fn start_tunnel(
    app: AppHandle,
    state: State<AppState>,
    config: AppConfig,
) -> Result<TunnelStatus, String> {
    stop_core_inner(&state);

    let profile = config
        .profiles
        .iter()
        .find(|p| p.id == config.active_profile_id)
        .ok_or_else(|| "Добавьте или выберите профиль сервера во вкладке «Профили»".to_string())?;

    let peer = profile.peer.trim();
    let password = profile.password.trim();
    if peer.is_empty() || password.is_empty() {
        return Err("Заполните адрес сервера (IP:Порт) и пароль подключения".into());
    }

    let is_raw = config.tunnel_protocol.eq_ignore_ascii_case("raw");
    let is_wintun = is_raw || config.connection_mode.eq_ignore_ascii_case("wintun");
    if is_wintun && !is_process_elevated() {
        return Err("Для режима TUN (весь трафик) запустите программу от имени Администратора".into());
    }

    let peer_with_port = if is_raw {
        let host = peer.split(':').next().unwrap_or(peer).trim();
        let rp = if config.raw_port == 0 { 56003 } else { config.raw_port };
        format!("{host}:{rp}")
    } else if peer.contains(':') {
        peer.to_string()
    } else {
        format!("{peer}:56000")
    };

    let auth_mode = config.vk_auth_mode.to_lowercase();
    let hashes = if !profile.vk_hashes.trim().is_empty() {
        profile.vk_hashes.trim().to_string()
    } else {
        config.vk_hashes.trim().to_string()
    };
    let cookies = if !config.vk_cookies.trim().is_empty() {
        config.vk_cookies.trim().to_string()
    } else {
        profile.vk_cookies.trim().to_string()
    };

    if auth_mode != "teams" && hashes.is_empty() {
        return Err("Для выбранного режима VK укажите хотя бы 1 хеш звонка".into());
    }

    let bin = find_core_binary()?;
    let socks_addr = format!("127.0.0.1:{}", config.socks_port);
    let core_mode = if is_raw {
        "rawtun"
    } else if is_wintun {
        "wintun"
    } else {
        "socks"
    };

    let mut cmd = Command::new(&bin);
    cmd.args([
        "-mode",
        core_mode,
        "-peer",
        &peer_with_port,
        "-password",
        password,
        "-vk-auth",
        &auth_mode,
        "-n",
        &config.workers.to_string(),
        "-turn-transport",
        &config.turn_transport,
        "-obfs",
        &config.obfs_mode,
        "-go-dns",
        &config.go_dns,
        "-device-id",
        "windows-desktop",
    ]);

    if !is_wintun {
        cmd.args(["-socks", &socks_addr]);
    }
    if !hashes.is_empty() {
        cmd.args(["-vk", &hashes]);
    }
    if auth_mode == "cookies" && !cookies.is_empty() {
        cmd.args(["-vk-cookies", &cookies]);
    }

    if let Some(dir) = bin.parent() {
        cmd.current_dir(dir);
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Не удалось запустить ядро ({}): {e}", bin.display()))?;

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Ok(mut st) = state.status.lock() {
        *st = "connecting".into();
    }
    let _ = app.emit("core-status", "connecting");

    if !is_wintun && config.system_proxy {
        if let Err(e) = apply_windows_proxy(true, config.socks_port) {
            let _ = app.emit("core-log", format!("[UI] Не удалось включить системный прокси: {e}"));
        } else if let Ok(mut px) = state.proxy_enabled_by_app.lock() {
            *px = true;
        }
    }

    {
        let mut guard = state.core.lock().map_err(|_| "Lock error".to_string())?;
        *guard = Some(CoreProcess { child, stdin });
    }

    let status_arc = state.status.clone();
    let core_arc = state.core.clone();
    let proxy_arc = state.proxy_enabled_by_app.clone();

    let check_connected = |line: &str| {
        line.contains("[TUN] Wintun")
            || line.contains("SOCKS5")
            || line.contains("Userspace WireGuard up")
            || line.contains("DTLS handshake")
    };

    let log_arc = {
        let lp = log_file_path();
        if let Some(parent) = lp.parent() {
            let _ = fs::create_dir_all(parent);
        }
        Arc::new(Mutex::new(fs::File::create(&lp).ok()))
    };

    if let Some(out) = stdout {
        let app_clone = app.clone();
        let st_clone = status_arc.clone();
        let lf_clone = log_arc.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut f_guard) = lf_clone.lock() {
                    if let Some(ref mut f) = *f_guard {
                        let _ = writeln!(f, "{line}");
                    }
                }
                if check_connected(&line) {
                    if let Ok(mut st) = st_clone.lock() {
                        if *st != "connected" {
                            *st = "connected".into();
                            let _ = app_clone.emit("core-status", "connected");
                        }
                    }
                }
                let _ = app_clone.emit("core-log", line);
            }
        });
    }

    if let Some(err) = stderr {
        let app_clone = app.clone();
        let st_clone = status_arc.clone();
        let lf_clone = log_arc;
        std::thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut f_guard) = lf_clone.lock() {
                    if let Some(ref mut f) = *f_guard {
                        let _ = writeln!(f, "{line}");
                    }
                }
                if check_connected(&line) {
                    if let Ok(mut st) = st_clone.lock() {
                        if *st != "connected" {
                            *st = "connected".into();
                            let _ = app_clone.emit("core-status", "connected");
                        }
                    }
                }
                let _ = app_clone.emit("core-log", line);
            }
            if let Ok(mut g) = core_arc.lock() {
                if g.as_ref().map(|p| p.child.id()) == Some(pid) {
                    if let Some(mut p) = g.take() {
                        let _ = p.child.wait();
                    }
                    if let Ok(mut st) = st_clone.lock() {
                        *st = "disconnected".into();
                    }
                    if let Ok(mut px) = proxy_arc.lock() {
                        if *px {
                            let _ = apply_windows_proxy(false, 0);
                            *px = false;
                        }
                    }
                    let _ = app_clone.emit("core-status", "disconnected");
                }
            }
        });
    }

    Ok(TunnelStatus {
        state: "connecting".into(),
        pid: Some(pid),
        is_admin: is_process_elevated(),
    })
}

#[tauri::command]
fn stop_tunnel(app: AppHandle, state: State<AppState>) -> TunnelStatus {
    stop_core_inner(&state);
    let _ = app.emit("core-status", "disconnected");
    let _ = app.emit("core-log", "[UI] Туннель остановлен");
    TunnelStatus {
        state: "disconnected".into(),
        pid: None,
        is_admin: is_process_elevated(),
    }
}

fn main() {
    let app_state = AppState {
        core: Arc::new(Mutex::new(None)),
        status: Arc::new(Mutex::new("disconnected".into())),
        proxy_enabled_by_app: Arc::new(Mutex::new(false)),
        geoip_cache: Arc::new(Mutex::new(HashMap::new())),
    };

    tauri::Builder::default()
        .manage(app_state)
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Открыть RTpTUN", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let _ = TrayIconBuilder::new()
                    .icon(icon)
                    .menu(&menu)
                    .tooltip("RTpTUN Desktop")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "quit" => {
                            let st = app.state::<AppState>();
                            stop_core_inner(&st);
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .build(app);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let st = window.app_handle().state::<AppState>();
                stop_core_inner(&st);
            }
        })
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            import_configs,
            read_clipboard,
            open_logs_dir,
            resolve_geoip,
            ping_server,
            check_for_updates,
            download_and_run_update,
            get_status,
            relaunch_as_admin,
            start_tunnel,
            stop_tunnel
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
