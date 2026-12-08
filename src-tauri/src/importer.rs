use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::process::Command;
use url::Url;

use crate::Profile;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const SECURE_KEY: &str = "rtptun_secure_shield_key_2026";
const COOKIE_PREFIX_V1: &str = "vkc1:";
const COOKIE_PREFIX_V2: &str = "vkc2:";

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

    if line.starts_with("rtptun://") || line.starts_with("wdtt://") {
        let parsed = Url::parse(&line).ok();
        let after_scheme = line.split_once("://").map(|x| x.1).unwrap_or("");
        let has_host_pass = parsed
            .as_ref()
            .map(|u| {
                u.host_str().is_some()
                    && u.query_pairs().any(|(k, _)| k == "pass" || k == "password")
            })
            .unwrap_or(false);

        if has_host_pass {
            let u = parsed?;
            let host = u.host_str()?.to_string();
            let port = u.port().unwrap_or(56000);
            let mut pass = String::new();
            let mut hashes = String::new();
            let mut workers = 18u32;
            let mut name_param = String::new();
            let mut cookies = String::new();
            let mut auth_mode = String::new();
            let mut locked = false;

            for (k, v) in u.query_pairs() {
                match k.as_ref() {
                    "pass" | "password" => pass = v.to_string(),
                    "hashes" | "vk" => hashes = v.to_string(),
                    "workers" | "n" => workers = v.parse().unwrap_or(18).clamp(1, 162),
                    "name" => name_param = v.to_string(),
                    "vkCookies" | "cookies" => cookies = decrypt_cookies_token(&v),
                    "vkAuth" | "vkAuthMode" => auth_mode = v.to_string(),
                    "locked" | "readonly" => locked = v == "1" || v.eq_ignore_ascii_case("true"),
                    _ => {}
                }
            }
            if pass.is_empty() {
                return None;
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
                .unwrap_or_else(|| format!("Сервер {host}"));

            return Some(Profile {
                id: new_profile_id(),
                name,
                peer: format!("{host}:{port}"),
                password: pass,
                vk_hashes: hashes,
                vk_auth_mode: auth_mode,
                workers,
                vk_cookies: cookies,
                is_read_only: locked,
                country_code: String::new(),
            });
        } else {
            if let Some(mut prof) = decrypt_blob_to_profile(after_scheme) {
                if let Some(fname) = fragment_name.filter(|s| !s.is_empty()) {
                    prof.name = fname;
                }
                return Some(prof);
            }
            // Формат через двоеточие: wdtt://ip:dtlsPort:wgPort:localPort:password[:hash]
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
                    });
                }
            }
            return None;
        }
    }

    if line.starts_with("ptvb://") || line.starts_with("qwdtt://") {
        let after_scheme = line.split_once("://").map(|x| x.1).unwrap_or("");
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
                });
            }
        }
    }

    decrypt_blob_to_profile(&line)
}

fn parse_json_profiles(raw: &str) -> Option<Vec<Profile>> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let arr = if let Some(a) = val.as_array() {
        a.clone()
    } else if let Some(a) = val.get("profiles").and_then(|v| v.as_array()) {
        a.clone()
    } else if val.is_object() {
        vec![val]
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
        if host.is_empty() || pass.is_empty() {
            continue;
        }
        let port = item.get("port").and_then(|v| v.as_u64()).unwrap_or(56000);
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
            .get("vkHashes")
            .or_else(|| item.get("vk_hashes"))
            .or_else(|| item.get("hashes"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cookies = item
            .get("vkCookies")
            .or_else(|| item.get("vk_cookies"))
            .and_then(|v| v.as_str())
            .map(decrypt_cookies_token)
            .unwrap_or_default();
        let auth_mode = item
            .get("vkAuthMode")
            .or_else(|| item.get("vk_auth_mode"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                if !cookies.is_empty() {
                    "cookies".to_string()
                } else {
                    "teams".to_string()
                }
            });
        let workers = item
            .get("workersPerHash")
            .or_else(|| item.get("workers"))
            .and_then(|v| v.as_u64())
            .unwrap_or(18)
            .clamp(1, 162) as u32;
        let locked = item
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
        });
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn fetch_url_text(url: &str) -> Result<String, String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args(["-fsSL", "--max-time", "15", url]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .map_err(|e| format!("Не удалось выполнить curl.exe: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Ошибка загрузки подписки: {}", err.trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub fn import_from_input(raw_input: &str) -> Result<Vec<Profile>, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("Пустая строка для импорта".into());
    }

    let content = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        fetch_url_text(trimmed)?
    } else {
        trimmed.to_string()
    };

    if let Some(json_profiles) = parse_json_profiles(&content) {
        return Ok(json_profiles);
    }

    let mut profiles = Vec::new();
    for line in content.lines() {
        if let Some(p) = parse_single_line_config(line) {
            profiles.push(p);
        }
    }

    // If base64-encoded subscription body (like Clash/v2ray base64)
    if profiles.is_empty() {
        if let Some(decoded) = decode_b64_any(content.trim()) {
            if let Ok(text) = String::from_utf8(decoded) {
                if let Some(json_profiles) = parse_json_profiles(&text) {
                    return Ok(json_profiles);
                }
                for line in text.lines() {
                    if let Some(p) = parse_single_line_config(line) {
                        profiles.push(p);
                    }
                }
            }
        }
    }

    if profiles.is_empty() {
        Err("Не удалось распознать конфиг (поддерживаются rtptun://, wdtt://, Base64-ключи, JSON и https:// подписки)".into())
    } else {
        Ok(profiles)
    }
}
