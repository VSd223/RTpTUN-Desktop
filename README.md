# RTpTUN Desktop (Windows 32-bit & 64-bit)

Десктоп-клиент для **RTpTUN** на базе **Tauri 2 (Rust)** и **Go (`go_core`)** с поддержкой полноценного системного **TUN-режима (Wintun)** и **SOCKS5-прокси** для **Windows x64 (64-бит)** и **Windows x86 (32-бит)**.

<p align="center">
  <img src="docs/screenshots/home-connected.png" width="420" alt="Главная — Тёмная тема" />
  <img src="docs/screenshots/collapsed-update.png" width="420" alt="Свёрнутая панель и обновление — AMOLED" />
  <br/>
  <img src="docs/screenshots/servers-light.png" width="420" alt="Серверы — Светлая тема" />
  <img src="docs/screenshots/logs-pipeline.png" width="420" alt="Логи и live-пайплайн" />
</p>

<details>
<summary>Ещё скриншот: Настройки, темы и горячие клавиши</summary>
<p align="center">
  <img src="docs/screenshots/settings-custom.png" width="620" alt="Настройки и кастомизация" />
</p>
</details>

## Возможности
- **TUN-режим (весь трафик ПК):** виртуальный сетевой адаптер `RTpTUN` через Wintun с автоматической маршрутизацией и привязкой исходящих сокетов ядра к физическому интерфейсу (`IP_UNICAST_IF`).
- **Режим SOCKS5-прокси:** локальный SOCKS5-сервер (`127.0.0.1:1080`) с опциональным авто-прокси Windows.
- **Режимы авторизации VK:**
  - `VK Teams` (без хешей, cookies и капчи, до 54 потоков с независимым кэшем на каждую группу)
  - `Анонимно` (по VK-хешам звонков)
  - `Cookies VK` (1 хеш + загрузка cookies из `.txt` или текста)
- **Импорт профилей:** из буфера обмена, файла или по ссылке (`https://...` подписки, `rtptun://...`, `wdtt://...`, `qwdtt://...`, `ptvb://...`, Base64, JSON).
- **Мониторинг и логи:** 4-шаговый live-пайплайн (`VK → TURN → DTLS → Туннель`), группировка повторяющихся строк, проверка пинга при подключённом VPN, замер скорости `↑`/`↓` и таймер сессии.
- **Кастомизация и UX:** кастомная шапка окна со скруглёнными углами, сворачиваемая боковая панель (`Ctrl+B`), темы (**Тёмная**, **AMOLED**, **Светлая**), 6 цветовых палитр, плавные анимации и полное управление с клавиатуры (`1`–`4`, `Space`, `P`, `↑`/`↓`, `Esc`).
- **Автообновление:** проверка новых версий через GitHub Releases с плавающим уведомлением и кнопкой «Обновить».

## Горячие клавиши
- `1`–`4` (или `Ctrl+1`–`4`) — переключение вкладок
- `Space` — подключить / отключить VPN
- `P` — проверить пинг до активного сервера
- `↑` / `↓` и `Enter` — навигация и выбор сервера
- `Ctrl+B` — свернуть / развернуть боковую панель
- `Ctrl+N` / `Ctrl+I` / `Ctrl+V` — новый профиль, импорт, вставка из буфера
- `Esc` — закрыть окно, меню или снять фокус

## Сборка из исходников (Windows x64 и x86)
Требуются **Go 1.24+**, **Rust** (`cargo` с целями `x86_64-pc-windows-msvc` и `i686-pc-windows-msvc`) и **Node.js** (для `tauri-cli`).

Для автоматической сборки установщиков (`-setup.exe`) и portable-архивов (`-portable.zip`) сразу под 64-бит и 32-бит:
```powershell
.\build-all.ps1
```

Либо вручную для одной архитектуры:
1. Собрать Go-ядро (`amd64` для x64 или `386` для 32-бит x86):
   ```powershell
   cd go_core
   $env:GOOS="windows"; $env:GOARCH="amd64"
   go build -ldflags="-s -w" -o ..\src-tauri\binaries\rtptun-core-x86_64-pc-windows-msvc.exe .
   ```
2. Положить соответствующий `wintun.dll` (`amd64` или `x86`) в `src-tauri\binaries\wintun.dll`.
3. Собрать приложение и установщик:
   ```powershell
   cd ..\src-tauri
   npx @tauri-apps/cli@2 build --target x86_64-pc-windows-msvc --bundles nsis
   ```
