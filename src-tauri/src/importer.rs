use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::process::Command;
use url::Url;

use crate::{Profile, SubscriptionInfo};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const SECURE_KEY: &str = "rtptun_secure_shield_key_2026";
const COOKIE_PREFIX_V1: &str = "vkc1:";
const COOKIE_PREFIX_V2: &str = "vkc2:";

#[derive(Debug, Clone, Serialize)]
pub struct ImportResult {
    pub profiles: Vec<Profile>,
    pub subscription: Option<SubscriptionInfo>,
}

fn xor_cipher(input: &[u8], key: &str) -> Vec<u8> {
    let kb = key.as_bytes();
    input
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ kb[i % kb.len()])
        .collect()
}

fn sha256_stream_xor(data: &[u8], salt: &[u8], key: &str) -> Vec<u8> {
    let kb = key.as_bytes();
    let mut out = vec![0u8; data.len()];
    let mut offset = 0usize;
    let mut block_idx = 0u32;
    while offset < data.len() {
        let mut hasher = Sha256::new();
        hasher.update(kb);
        hasher.update(salt);
        hasher.update(block_idx.to_be_bytes());
        let ks = hasher.finalize();
        let take = (data.len() - offset).min(ks.len());
        for i in 0..take {
            out[offset + i] = data[offset + i] ^ ks[i];
        }
        offset += take;
        block_idx = block_idx.wrapping_add(1);
    }
    out
}

fn decode_b64_any(s: &str) -> Option<Vec<u8>> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    STANDARD
        .decode(&cleaned)
        .or_else(|_| URL_SAFE.decode(&cleaned))
        .or_else(|_| URL_SAFE_NO_PAD.decode(&cleaned))
        .ok()
}

pub fn decrypt_cookies_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(b64) = trimmed.strip_prefix(COOKIE_PREFIX_V2) {
        if let Some(payload) = decode_b64_any(b64) {
            if payload.len() > 4 {
                let (salt, cipher) = payload.split_at(4);
                let dec = sha256_stream_xor(cipher, salt, SECURE_KEY);
                return String::from_utf8_lossy(&dec).trim().to_string();
            }
        }
        return String::new();
    }
    if let Some(b64) = trimmed.strip_prefix(COOKIE_PREFIX_V1) {
        if let Some(decoded) = decode_b64_any(b64) {
            let dec = xor_cipher(&decoded, SECURE_KEY);
            return String::from_utf8_lossy(&dec).trim().to_string();
        }
        return String::new();
    }
    trimmed.to_string()
}

fn new_profile_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("imp-{ms}-{seq}")
}

pub fn decrypt_blob_to_profile(blob: &str) -> Option<Profile> {
    let decoded = decode_b64_any(blob.trim())?;
    let dec = xor_cipher(&decoded, SECURE_KEY);
    let raw = String::from_utf8(dec).ok()?.trim().to_string();
    let parts: Vec<&str> = if raw.contains('|') {
        raw.split('|').collect()
    } else {
        raw.split(|c| c == ':' || c == ';' || c == ',').collect()
    };
    if parts.len() < 3 {
        return None;
    }
    let host = parts[0].trim();
    let port: u16 = parts[1].trim().parse().unwrap_or(56000);
    let pass = parts[2].trim();
    if host.is_empty() || pass.is_empty() {
        return None;
    }
    let hashes = parts.get(3).map(|s| s.trim()).unwrap_or("").to_string();
    let raw_name = parts.get(4).map(|s| s.trim()).unwrap_or("");
    let display_name = if !raw_name.is_empty() {
        raw_name.to_string()
    } else {
        format!("Сервер {host}")
    };
    let workers: u32 = parts
        .get(6)
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(18)
        .clamp(1, 162);
    let cookies = parts
        .get(8)
        .map(|s| decrypt_cookies_token(s))
        .unwrap_or_default();
    let raw_auth = parts.get(9).map(|s| s.trim()).unwrap_or("");
    let auth_mode = if !raw_auth.is_empty() {
        raw_auth.to_string()
    } else if !cookies.is_empty() {
        "cookies".to_string()
    } else {
        "teams".to_string()
    };

    Some(Profile {
        id: new_profile_id(),
        name: display_name,
        peer: format!("{host}:{port}"),
        password: pass.to_string(),
        vk_hashes: hashes,
        vk_auth_mode: auth_mode,
        workers,
        vk_cookies: cookies,
        is_read_only: true,
        country_code: String::new(),
        group_id: String::new(),
    })
}

fn parse_config_uri(line: &str, fragment_name: Option<String>) -> Option<Profile> {
    let normalized = line
        .replace("rtptun:config", "rtptun://config")
        .replace("qrtptun:config", "qrtptun://config")
        .replace("wdtt:config", "wdtt://config")
        .replace("ptvb:config", "ptvb://config");
    let u = Url::parse(&normalized).ok()?;

    let mut peer = String::new();
    let mut pass = String::new();
    let mut hashes = String::new();
    let mut workers = 18u32;
    let mut name_param = String::new();
    let mut cookies = String::new();
    let mut raw_vkc = String::new();
    let mut auth_mode = String::new();
    let mut locked = false;

    for (k, v) in u.query_pairs() {
        match k.as_ref() {
            "peer" => peer = v.to_string(),
            "pass" | "password" => pass = v.to_string(),
            "hashes" | "vk" => hashes = v.to_string(),
            "workers" | "n" => workers = v.parse().unwrap_or(18).clamp(1, 162),
            "name" => name_param = v.to_string(),
            "vkc" | "vkCookies" | "cookies" => {
                raw_vkc = v.to_string();
                cookies = decrypt_cookies_token(&v);
            }
            "vkAuth" | "vkAuthMode" => auth_mode = v.to_string(),
            "locked" | "readonly" => locked = v == "1" || v.eq_ignore_ascii_case("true"),
            _ => {}
        }
    }

    if peer.is_empty() {
        if let Some(h) = u.host_str() {
            if h != "config" && !pass.is_empty() {
                let port = u.port().unwrap_or(56000);
                peer = format!("{h}:{port}");
            }
        }
    }

    if peer.is_empty() {
        return None;
    }

    if raw_vkc.starts_with(COOKIE_PREFIX_V1) || raw_vkc.starts_with(COOKIE_PREFIX_V2) {
        locked = true;
    }
    if auth_mode.is_empty() {
        auth_mode = if !cookies.is_empty() {
            "cookies".to_string()
        } else {
            "teams".to_string()
        };
    }

    let name = fragment_name
        .filter(|s| !s.is_empty())
        .or_else(|| if name_param.is_empty() { None } else { Some(name_param) })
        .unwrap_or_else(|| format!("Сервер {peer}"));

    Some(Profile {
        id: new_profile_id(),
        name,
        peer,
        password: pass,
        vk_hashes: hashes,
        vk_auth_mode: auth_mode,
        workers,
        vk_cookies: cookies,
        is_read_only: locked,
        country_code: String::new(),
        group_id: String::new(),
    })
}

pub fn parse_single_line_config(raw_line: &str) -> Option<Profile> {
    let mut line = raw_line.trim().to_string();
    if line.is_empty() {
        return None;
    }
    let mut fragment_name: Option<String> = None;
    if let Some(hash_idx) = line.find('#') {
        let frag = line[hash_idx + 1..].trim();
        if !frag.is_empty() {
            fragment_name = Some(
                url::form_urlencoded::parse(frag.as_bytes())
                    .next()
                    .map(|(k, v)| if v.is_empty() { k.to_string() } else { format!("{k}={v}") })
                    .unwrap_or_else(|| frag.to_string()),
            );
        }
        line = line[..hash_idx].trim().to_string();
    }

    let lower = line.to_lowercase();
    if lower.starts_with("rtptun:")
        || lower.starts_with("qrtptun:")
        || lower.starts_with("wdtt:")
        || lower.starts_with("qwdtt:")
        || lower.starts_with("ptvb:")
    {
        if let Some(p) = parse_config_uri(&line, fragment_name.clone()) {
            return Some(p);
        }

        let after_scheme = line
            .split_once("://")
            .map(|x| x.1)
            .or_else(|| line.split_once(':').map(|x| x.1))
            .unwrap_or("");

        if let Some(mut prof) = decrypt_blob_to_profile(after_scheme) {
            if let Some(fname) = fragment_name.filter(|s| !s.is_empty()) {
                prof.name = fname;
            }
            return Some(prof);
        }

        let parts: Vec<&str> = after_scheme.split(':').collect();
        if parts.len() >= 5 {
            let ip = parts[0].trim();
            let dtls_port: u16 = parts[1].trim().parse().unwrap_or(56000);
            let pass = parts[4].trim();
            let hashes = if parts.len() > 5 {
                parts[5..].join(":").trim().to_string()
            } else {
                String::new()
            };
            if !ip.is_empty() && !pass.is_empty() {
                let name = fragment_name
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("Сервер {ip}"));
                return Some(Profile {
                    id: new_profile_id(),
                    name,
                    peer: format!("{ip}:{dtls_port}"),
                    password: pass.to_string(),
                    vk_auth_mode: if hashes.is_empty() { "teams".into() } else { "anonymous".into() },
                    vk_hashes: hashes,
                    workers: 18,
                    vk_cookies: String::new(),
                    is_read_only: false,
                    country_code: String::new(),
                    group_id: String::new(),
                });
            }
        }
        return None;
    }

    decrypt_blob_to_profile(&line)
}

fn parse_json_payload(raw: &str, source_url: &str, mark_readonly: bool) -> Option<ImportResult> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;

    let mut sub_info = SubscriptionInfo {
        source_url: source_url.to_string(),
        ..Default::default()
    };

    let arr = if let Some(a) = val.as_array() {
        if let Some(first) = a.first() {
            sub_info.name = first
                .get("groupName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
        }
        a.clone()
    } else if val.is_object() {
        sub_info.name = val
            .get("subscriptionName")
            .or_else(|| val.get("groupName"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        sub_info.description = val
            .get("description")
            .or_else(|| val.get("info"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        sub_info.traffic_used_mb = val
            .get("trafficUsedMb")
            .or_else(|| val.get("trafficMb"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        sub_info.traffic_limit_mb = val
            .get("trafficLimitMb")
            .or_else(|| val.get("trafficLimit"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        sub_info.updated_at = val
            .get("updatedAt")
            .or_else(|| val.get("updated"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if let Some(a) = val
            .get("profiles")
            .or_else(|| val.get("servers"))
            .and_then(|v| v.as_array())
        {
            a.clone()
        } else {
            vec![val]
        }
    } else {
        return None;
    };

    let mut out = Vec::new();
    for item in arr {
        let host = item
            .get("peer")
            .or_else(|| item.get("host"))
            .or_else(|| item.get("ip"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let pass = item
            .get("password")
            .or_else(|| item.get("pass"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if host.is_empty() {
            continue;
        }
        let port = item
            .get("port")
            .or_else(|| item.get("listenPort"))
            .and_then(|v| v.as_u64())
            .unwrap_or(56000);
        let peer = if host.contains(':') {
            host.to_string()
        } else {
            format!("{host}:{port}")
        };
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Сервер")
            .to_string();
        let hashes = item
            .get("hashes")
            .or_else(|| item.get("vkHashes"))
            .or_else(|| item.get("vk_hashes"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cookies = item
            .get("vkc")
            .or_else(|| item.get("vkCookies"))
            .or_else(|| item.get("vk_cookies"))
            .or_else(|| item.get("cookies"))
            .and_then(|v| v.as_str())
            .map(decrypt_cookies_token)
            .unwrap_or_default();
        let auth_mode = item
            .get("vkAuthMode")
            .or_else(|| item.get("vkAuth"))
            .or_else(|| item.get("vk_auth_mode"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if !cookies.is_empty() {
                    "cookies".to_string()
                } else {
                    "teams".to_string()
                }
            });
        let workers = item
            .get("workers")
            .or_else(|| item.get("workersPerHash"))
            .and_then(|v| v.as_u64())
            .unwrap_or(18)
            .clamp(1, 162) as u32;
        let locked = mark_readonly
            || item
                .get("isReadOnly")
                .or_else(|| item.get("locked"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

        out.push(Profile {
            id: new_profile_id(),
            name,
            peer,
            password: pass.to_string(),
            vk_hashes: hashes,
            vk_auth_mode: auth_mode,
            workers,
            vk_cookies: cookies,
            is_read_only: locked,
            country_code: String::new(),
            group_id: String::new(),
        });
    }

    if out.is_empty() {
        None
    } else {
        let has_sub_meta = !source_url.is_empty()
            || !sub_info.name.is_empty()
            || !sub_info.description.is_empty()
            || sub_info.traffic_limit_mb > 0.0
            || sub_info.traffic_used_mb > 0.0;
        Some(ImportResult {
            profiles: out,
            subscription: if has_sub_meta { Some(sub_info) } else { None },
        })
    }
}

#[derive(Default)]
struct HttpHeadersMeta {
    title: String,
    description: String,
    used_mb: f64,
    limit_mb: f64,
}

fn decode_header_title(raw: &str) -> String {
    let t = raw.trim();
    if let Some(b64) = t.strip_prefix("base64:") {
        if let Some(bytes) = decode_b64_any(b64) {
            if let Ok(s) = String::from_utf8(bytes) {
                return s.trim().to_string();
            }
        }
    }
    t.to_string()
}

fn parse_userinfo_header(raw: &str) -> (f64, f64) {
    let mut upload = 0f64;
    let mut download = 0f64;
    let mut total = 0f64;
    for part in raw.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            let val = v.trim().parse::<f64>().unwrap_or(0.0);
            match k.trim().to_ascii_lowercase().as_str() {
                "upload" => upload = val,
                "download" => download = val,
                "total" => total = val,
                _ => {}
            }
        }
    }
    let mb = 1024.0 * 1024.0;
    ((upload + download) / mb, total / mb)
}

fn fetch_url_with_headers(url: &str) -> Result<(String, HttpHeadersMeta), String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-i",
        "-sS",
        "-L",
        "--max-time",
        "20",
        "-A",
        "RTPTun-Core-Engine/2026 (Windows; x64; SecureClient)",
        "-H",
        "X-Client-Platform: RTpTUN-Android",
        "-H",
        "Accept: text/plain, application/json, */*",
        url,
    ]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .map_err(|e| format!("Не удалось выполнить curl.exe: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Ошибка загрузки подписки: {}", err.trim()));
    }
    let full = String::from_utf8_lossy(&out.stdout).to_string();
    let mut meta = HttpHeadersMeta::default();

    // Split final HTTP headers from body (handle 302 redirects with multiple header blocks)
    let mut body = full.as_str();
    let mut headers_block = "";
    if let Some(pos) = full.rfind("\r\n\r\n") {
        headers_block = &full[..pos];
        body = &full[pos + 4..];
    } else if let Some(pos) = full.rfind("\n\n") {
        headers_block = &full[..pos];
        body = &full[pos + 2..];
    }

    for line in headers_block.lines() {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim().to_ascii_lowercase().as_str() {
                "profile-title" | "x-subscription-title" => {
                    meta.title = decode_header_title(v);
                }
                "profile-description" | "x-subscription-description" | "description" => {
                    meta.description = decode_header_title(v);
                }
                "subscription-userinfo" => {
                    let (u, l) = parse_userinfo_header(v);
                    meta.used_mb = u;
                    meta.limit_mb = l;
                }
                _ => {}
            }
        }
    }

    Ok((body.to_string(), meta))
}

fn parse_payload(content: &str, source_url: &str) -> Option<ImportResult> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return None;
    }

    let is_remote = !source_url.is_empty();

    let mut direct_lines = Vec::new();
    for line in trimmed.lines() {
        if let Some(mut p) = parse_single_line_config(line) {
            if is_remote {
                p.is_read_only = true;
            }
            direct_lines.push(p);
        }
    }
    if !direct_lines.is_empty() {
        return Some(ImportResult {
            profiles: direct_lines,
            subscription: if is_remote {
                Some(SubscriptionInfo {
                    source_url: source_url.to_string(),
                    ..Default::default()
                })
            } else {
                None
            },
        });
    }

    if let Some(res) = parse_json_payload(trimmed, source_url, is_remote) {
        return Some(res);
    }

    if let Some(decoded) = decode_b64_any(trimmed) {
        if let Ok(text) = String::from_utf8(decoded) {
            let dec_trimmed = text.trim();
            if let Some(res) = parse_json_payload(dec_trimmed, source_url, is_remote) {
                return Some(res);
            }
            let mut dec_lines = Vec::new();
            for line in dec_trimmed.lines() {
                if let Some(mut p) = parse_single_line_config(line) {
                    if is_remote {
                        p.is_read_only = true;
                    }
                    dec_lines.push(p);
                }
            }
            if !dec_lines.is_empty() {
                return Some(ImportResult {
                    profiles: dec_lines,
                    subscription: if is_remote {
                        Some(SubscriptionInfo {
                            source_url: source_url.to_string(),
                            ..Default::default()
                        })
                    } else {
                        None
                    },
                });
            }
        }
    }

    None
}

pub fn import_from_input(raw_input: &str) -> Result<ImportResult, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("Пустая строка для импорта".into());
    }

    let (content, source_url, meta) =
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            let (body, m) = fetch_url_with_headers(trimmed)?;
            (body, trimmed, m)
        } else {
            (trimmed.to_string(), "", HttpHeadersMeta::default())
        };

    let mut result = parse_payload(&content, source_url).ok_or_else(|| {
        "Не удалось распознать конфиг (поддерживаются rtptun://, wdtt://, Base64-ключи, JSON и https:// подписки)".to_string()
    })?;

    if !source_url.is_empty() {
        let sub_id = format!(
            "sub-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        let fallback_host = Url::parse(source_url)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()))
            .unwrap_or_else(|| "Подписка".into());

        let mut sub = result.subscription.unwrap_or_default();
        sub.id = sub_id.clone();
        sub.source_url = source_url.to_string();
        if sub.name.trim().is_empty() {
            sub.name = if !meta.title.is_empty() {
                meta.title
            } else {
                fallback_host
            };
        }
        if sub.description.trim().is_empty() && !meta.description.is_empty() {
            sub.description = meta.description;
        }
        if sub.traffic_used_mb <= 0.0 && meta.used_mb > 0.0 {
            sub.traffic_used_mb = meta.used_mb;
        }
        if sub.traffic_limit_mb <= 0.0 && meta.limit_mb > 0.0 {
            sub.traffic_limit_mb = meta.limit_mb;
        }
        for p in &mut result.profiles {
            p.group_id = sub_id.clone();
            p.is_read_only = true;
        }
        result.subscription = Some(sub);
    }

    Ok(result)
}
