!include "x64.nsh"
!include "FileFunc.nsh"

Unicode True
Name "RTpTUN Desktop ${VERSION}"
OutFile "${OUT_FILE}"
Icon "${ICON_FILE}"
RequestExecutionLevel admin
SilentInstall silent
SetCompressor /SOLID lzma

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "RTpTUN Desktop"
VIAddVersionKey "FileDescription" "RTpTUN Desktop Universal Installer (x64 / x86)"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

Section "Install"
  InitPluginsDir
  ${GetParameters} $R0
  SetOutPath "$PLUGINSDIR"

  ${If} ${RunningX64}
    File "/oname=setup.exe" "${X64_SETUP}"
  ${Else}
    File "/oname=setup.exe" "${X86_SETUP}"
  ${EndIf}

  ExecWait '"$PLUGINSDIR\setup.exe" $R0' $0
  SetErrorLevel $0
SectionEnd
