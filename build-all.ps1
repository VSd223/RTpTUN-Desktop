param(
    [switch]$SkipGo
)

$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$GoDir = Join-Path $Root "go_core"
$TauriDir = Join-Path $Root "src-tauri"
$BinDir = Join-Path $TauriDir "binaries"
$DistDir = Join-Path $Root "dist"

$CargoToml = Get-Content (Join-Path $TauriDir "Cargo.toml") -Raw
if ($CargoToml -match 'version\s*=\s*"([^"]+)"') {
    $Version = $Matches[1]
} else {
    throw "Failed to read version from Cargo.toml"
}

Write-Host "=== Building RTpTUN Desktop v$Version (x64 + x86) ===" -ForegroundColor Cyan

if (-not $SkipGo) {
    Push-Location $GoDir
    try {
        $env:GOOS = "windows"
        $env:CGO_ENABLED = "0"

        Write-Host "[1/4] Building Go core (amd64)..." -ForegroundColor Yellow
        $env:GOARCH = "amd64"
        go build -ldflags="-s -w" -o (Join-Path $BinDir "rtptun-core-x86_64-pc-windows-msvc.exe") .
        if ($LASTEXITCODE -ne 0) { throw "Go amd64 build failed" }

        Write-Host "[2/4] Building Go core (386 / 32-bit)..." -ForegroundColor Yellow
        $env:GOARCH = "386"
        go build -ldflags="-s -w" -o (Join-Path $BinDir "rtptun-core-i686-pc-windows-msvc.exe") .
        if ($LASTEXITCODE -ne 0) { throw "Go 386 build failed" }
    } finally {
        Pop-Location
    }
}

New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

$Targets = @(
    @{
        Name       = "x64"
        RustTarget = "x86_64-pc-windows-msvc"
        WintunDll  = "wintun-x64.dll"
        CoreBin    = "rtptun-core-x86_64-pc-windows-msvc.exe"
    },
    @{
        Name       = "x86"
        RustTarget = "i686-pc-windows-msvc"
        WintunDll  = "wintun-x86.dll"
        CoreBin    = "rtptun-core-i686-pc-windows-msvc.exe"
    }
)

Push-Location $TauriDir
try {
    foreach ($t in $Targets) {
        $arch = $t.Name
        $rustTarget = $t.RustTarget
        $wintunSrc = Join-Path $BinDir $t.WintunDll
        $wintunDst = Join-Path $BinDir "wintun.dll"

        if (-not (Test-Path $wintunSrc)) {
            throw "Missing $wintunSrc"
        }
        Copy-Item $wintunSrc $wintunDst -Force

        Write-Host "[3/4] Building Tauri ($arch -> $rustTarget)..." -ForegroundColor Yellow
        npx.cmd --yes @tauri-apps/cli@2 build --target $rustTarget --bundles nsis
        if ($LASTEXITCODE -ne 0) { throw "Tauri build failed for $rustTarget" }

        $nsisDir = Join-Path $TauriDir "target\$rustTarget\release\bundle\nsis"
        $setupExe = Get-ChildItem $nsisDir -Filter "*-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($setupExe) {
            $setupArchTag = if ($arch -eq "x86") { "win32-x86" } else { $arch }
            $outSetup = Join-Path $DistDir "RTpTUN.Desktop_${Version}_${setupArchTag}-setup.exe"
            Copy-Item $setupExe.FullName $outSetup -Force
            Write-Host "  -> $outSetup" -ForegroundColor Green
        }

        # Create Portable ZIP
        $releaseDir = Join-Path $TauriDir "target\$rustTarget\release"
        $appExe = Join-Path $releaseDir "rtptun-desktop.exe"
        $coreExe = Join-Path $BinDir $t.CoreBin
        $portableStage = Join-Path $env:TEMP "rtptun-portable-$arch"
        if (Test-Path $portableStage) { Remove-Item $portableStage -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $portableStage | Out-Null

        Copy-Item $appExe (Join-Path $portableStage "RTpTUN Desktop.exe") -Force
        Copy-Item $coreExe (Join-Path $portableStage "rtptun-core.exe") -Force
        Copy-Item $wintunSrc (Join-Path $portableStage "wintun.dll") -Force

        $outZip = Join-Path $DistDir "RTpTUN.Desktop_${Version}_${arch}-portable.zip"
        if (Test-Path $outZip) { Remove-Item $outZip -Force }
        Compress-Archive -Path "$portableStage\*" -DestinationPath $outZip -Force
        Remove-Item $portableStage -Recurse -Force
        Write-Host "  -> $outZip" -ForegroundColor Green
    }
} finally {
    # Restore x64 wintun.dll as default for local dev
    $defaultWintun = Join-Path $BinDir "wintun-x64.dll"
    if (Test-Path $defaultWintun) {
        Copy-Item $defaultWintun (Join-Path $BinDir "wintun.dll") -Force
    }
    Pop-Location
}

Write-Host "[4/4] Building Universal Setup (x64 + x86 auto-detect)..." -ForegroundColor Yellow
$Makensis = Get-Command makensis.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $Makensis) {
    $LocalNsis = Join-Path $env:LOCALAPPDATA "tauri\NSIS-3.13\makensis.exe"
    if (Test-Path $LocalNsis) { $Makensis = $LocalNsis }
}
if ($Makensis) {
    $X64Setup = Join-Path $DistDir "RTpTUN.Desktop_${Version}_x64-setup.exe"
    $X86Setup = Join-Path $DistDir "RTpTUN.Desktop_${Version}_win32-x86-setup.exe"
    $UniversalOut = Join-Path $DistDir "RTpTUN.Desktop_${Version}_universal-setup.exe"
    $IconFile = Join-Path $TauriDir "icons\icon.ico"
    $NsiScript = Join-Path $Root "universal-setup.nsi"
    & $Makensis `
        "/DVERSION=$Version" `
        "/DOUT_FILE=$UniversalOut" `
        "/DICON_FILE=$IconFile" `
        "/DX64_SETUP=$X64Setup" `
        "/DX86_SETUP=$X86Setup" `
        $NsiScript
    if ($LASTEXITCODE -ne 0) { throw "Universal NSIS build failed" }
    Write-Host "  -> $UniversalOut" -ForegroundColor Green
} else {
    Write-Warning "makensis.exe not found, skipping universal setup"
}

Write-Host "=== Done! Artifacts in $DistDir ===" -ForegroundColor Cyan
Get-ChildItem $DistDir | Select-Object Name, Length
