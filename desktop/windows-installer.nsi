; ESP32 Bench per-user Windows installer (NSIS 3.x)
; Built via: node desktop/build.cjs --package --windows-installer
; Or with a staging fixture: node desktop/build.cjs --installer-only --stage-dir /path/to/stage --installer-out /path/to/setup.exe
;
; Safety guarantees:
; - Generated per-file INSTALL_FILES_NSH and UNINSTALL_FILES_NSH manifests are required at compile time.
; - No wildcard deletions and no recursive RMDir /r are used anywhere in this script.
; - Refuses to install into unrelated populated folders or overwrite an unrelated Uninstall.exe.
; - Aborts upgrades if the previous uninstaller fails.
; - Preserves %APPDATA%\ESP32 Bench\workspace across upgrades and uninstalls.

Unicode true
ManifestDPIAware true

!ifndef APP_NAME
  !define APP_NAME "ESP32 Bench"
!endif
!ifndef APP_ID
  !define APP_ID "ESP32Bench"
!endif
!ifndef APP_PUBLISHER
  !define APP_PUBLISHER "ESP32 Bench"
!endif
!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef APP_VI_VERSION
  !define APP_VI_VERSION "${APP_VERSION}.0"
!endif
!ifndef APP_EXE
  !define APP_EXE "ESP32 Bench.exe"
!endif
!ifndef APP_ARCH
  !define APP_ARCH "x64"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined (e.g. -DSTAGE_DIR=dist/esp32-bench-win32-x64)."
!endif
!ifndef OUT_FILE
  !define OUT_FILE "ESP32-Bench-Setup-${APP_VERSION}-${APP_ARCH}.exe"
!endif
!ifndef COMPRESSOR
  !define COMPRESSOR "lzma"
!endif

!define INSTALL_MARKER ".esp32-bench-install.ini"
!define APP_REG_KEY "Software\${APP_NAME}"
!define UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

; Require generated per-file manifests at compile time (no wildcard/recursive fallback).
!ifndef INSTALL_FILES_NSH
  !error "INSTALL_FILES_NSH is required. Run desktop/build.cjs --package --windows-installer (or --installer-only --stage-dir <dir>)."
!endif
!if /fileexists "${INSTALL_FILES_NSH}"
!else
  !error "Missing INSTALL_FILES_NSH: ${INSTALL_FILES_NSH}"
!endif
!ifndef UNINSTALL_FILES_NSH
  !error "UNINSTALL_FILES_NSH is required. Run desktop/build.cjs --package --windows-installer (or --installer-only --stage-dir <dir>)."
!endif
!if /fileexists "${UNINSTALL_FILES_NSH}"
!else
  !error "Missing UNINSTALL_FILES_NSH: ${UNINSTALL_FILES_NSH}"
!endif

; Fail loudly at compile time if required runtime files are missing from STAGE_DIR.
!if /fileexists "${STAGE_DIR}/${APP_EXE}"
!else
  !error "Missing ${STAGE_DIR}/${APP_EXE}"
!endif
!if /fileexists "${STAGE_DIR}/resources/app/package.json"
!else
  !error "Missing ${STAGE_DIR}/resources/app/package.json"
!endif
!if /fileexists "${STAGE_DIR}/resources/app/desktop/main.cjs"
!else
  !error "Missing ${STAGE_DIR}/resources/app/desktop/main.cjs"
!endif
!if /fileexists "${STAGE_DIR}/resources/app/desktop/windows-deps.cjs"
!else
  !error "Missing ${STAGE_DIR}/resources/app/desktop/windows-deps.cjs"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/lab.exe"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/lab.exe"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/esp32_rev300_rom.elf"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/esp32_rev300_rom.elf"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/esp32s3_rev0_rom.elf"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/esp32s3_rev0_rom.elf"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/esp32c3_rev3_rom.elf"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/esp32c3_rev3_rom.elf"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32.bin"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32.bin"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32s3.bin"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32s3.bin"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32c3.bin"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/roms/micropython-1.29.0-esp32c3.bin"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/web/index.html"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/web/index.html"
!endif
!if /fileexists "${STAGE_DIR}/resources/bench/web/catalog.json"
!else
  !error "Missing ${STAGE_DIR}/resources/bench/web/catalog.json"
!endif

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

SetCompressor /SOLID ${COMPRESSOR}

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "${APP_REG_KEY}" "InstallDir"

BrandingText "${APP_NAME} ${APP_VERSION} (${APP_ARCH}, per-user)"
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${APP_VI_VERSION}"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey "FileDescription" "${APP_NAME} Setup (${APP_ARCH})"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) ${APP_PUBLISHER}"
VIAddVersionKey "InternalName" "${APP_ID}Setup"
VIAddVersionKey "OriginalFilename" "${APP_ID}-Setup-${APP_VERSION}-${APP_ARCH}.exe"

!ifdef ICON_FILE
  !define MUI_ICON "${ICON_FILE}"
  !define MUI_UNICON "${ICON_FILE}"
!endif

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Install ${APP_NAME} ${APP_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "This installs ${APP_NAME} for the current Windows user only (no administrator rights required).$\r$\n$\r$\nThe 3D workbench, simulator, examples, ROMs, and MicroPython firmware work offline right after install.$\r$\n$\r$\nYour projects live separately in %APPDATA%\${APP_NAME}\workspace and are preserved across upgrades and uninstalls."

!define MUI_COMPONENTSPAGE_SMALLDESC
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryPageLeave
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APP_NAME}"
!if /fileexists "${STAGE_DIR}/WINDOWS.md"
  !define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\WINDOWS.md"
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "Open Windows setup and troubleshooting guide"
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!endif

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

Var PrevDir
Var PrevVer
Var IsUpgrade
Var IsOwnedInstall
Var DirValid
Var DirError
Var HasVcRuntime
Var ArduinoCliPath
Var IconPath

Function StripTrailingSlash
  Exch $R0
  Push $R1
  loop:
    StrLen $R1 $R0
    ${If} $R1 <= 3
      Goto done
    ${EndIf}
    StrCpy $R1 $R0 1 -1
    ${If} $R1 == "\"
    ${OrIf} $R1 == "/"
      StrCpy $R0 $R0 -1
      Goto loop
    ${EndIf}
  done:
  Pop $R1
  Exch $R0
FunctionEnd

Function IsPathEqualOrInside
  ; Stack inputs: base, candidate -> output: 1 if candidate == base or inside base, else 0
  Exch $R1 ; candidate
  Exch
  Exch $R0 ; base
  Push $R2
  Push $R3
  StrCpy $R3 0
  ${If} $R0 == ""
    Goto done
  ${EndIf}
  Push $R0
  Call StripTrailingSlash
  Pop $R0
  Push $R1
  Call StripTrailingSlash
  Pop $R1
  ${If} $R1 == $R0
    StrCpy $R3 1
    Goto done
  ${EndIf}
  StrLen $R2 $R0
  StrCpy $R0 "$R0\"
  IntOp $R2 $R2 + 1
  StrCpy $R1 $R1 $R2
  ${If} $R1 == $R0
    StrCpy $R3 1
  ${EndIf}
  done:
  StrCpy $R0 $R3
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

Function CheckDirPopulated
  ; Sets $R0 to 1 if $INSTDIR exists and contains any entry other than . and .., else 0.
  Push $R1
  Push $R2
  StrCpy $R0 0
  IfFileExists "$INSTDIR\*.*" 0 done
  FindFirst $R1 $R2 "$INSTDIR\*.*"
  loop:
    ${If} $R2 == ""
      Goto close
    ${EndIf}
    ${If} $R2 != "."
    ${AndIf} $R2 != ".."
      StrCpy $R0 1
      Goto close
    ${EndIf}
    FindNext $R1 $R2
    Goto loop
  close:
  FindClose $R1
  done:
  Pop $R2
  Pop $R1
FunctionEnd

Function ValidateInstallDir
  StrCpy $DirValid 0
  StrCpy $DirError ""
  StrCpy $IsOwnedInstall 0

  ${If} $INSTDIR == ""
    StrCpy $DirError "Install folder cannot be empty."
    Return
  ${EndIf}

  Push $INSTDIR
  Call StripTrailingSlash
  Pop $INSTDIR

  ; Reject drive roots (e.g. C:\ or C:).
  StrLen $0 $INSTDIR
  ${If} $0 <= 3
    StrCpy $DirError "Cannot install directly into a drive root ($INSTDIR). Choose a dedicated folder such as $LOCALAPPDATA\Programs\${APP_NAME}."
    Return
  ${EndIf}

  ; Reject known shared/system/user root directories directly.
  ${If} $INSTDIR == $PROFILE
  ${OrIf} $INSTDIR == $LOCALAPPDATA
  ${OrIf} $INSTDIR == "$LOCALAPPDATA\Programs"
  ${OrIf} $INSTDIR == $APPDATA
  ${OrIf} $INSTDIR == $DESKTOP
  ${OrIf} $INSTDIR == $DOCUMENTS
  ${OrIf} $INSTDIR == $WINDIR
  ${OrIf} $INSTDIR == $PROGRAMFILES
  ${OrIf} $INSTDIR == $PROGRAMFILES64
    StrCpy $DirError "Cannot install directly into shared folder ($INSTDIR). Choose a dedicated subfolder such as $LOCALAPPDATA\Programs\${APP_NAME}."
    Return
  ${EndIf}

  ; Never install into the user workspace/projects data directory.
  Push "$APPDATA\${APP_NAME}"
  Push $INSTDIR
  Call IsPathEqualOrInside
  Pop $0
  ${If} $0 == 1
    StrCpy $DirError "Cannot install inside the user projects data directory ($APPDATA\${APP_NAME})."
    Return
  ${EndIf}

  ; Check whether target folder is empty or already populated.
  Call CheckDirPopulated
  ${If} $R0 == 0
    StrCpy $DirValid 1
    Return
  ${EndIf}

  ; A populated folder is only allowed when proven to be an existing install of THIS app.
  StrCpy $1 ""
  ${If} ${FileExists} "$INSTDIR\${INSTALL_MARKER}"
    ReadINIStr $1 "$INSTDIR\${INSTALL_MARKER}" "${APP_ID}" "AppId"
  ${EndIf}
  StrCpy $2 ""
  ${If} $PrevDir != ""
    Push $PrevDir
    Call StripTrailingSlash
    Pop $2
  ${EndIf}

  ${If} $1 == "${APP_ID}"
  ${AndIf} $2 == $INSTDIR
    StrCpy $IsOwnedInstall 1
    StrCpy $DirValid 1
    Return
  ${EndIf}

  StrCpy $DirError "The selected folder already contains files and is not an existing ${APP_NAME} installation managed by this installer:$\r$\n$INSTDIR$\r$\n$\r$\nChoose an empty folder (or a new folder name) to protect unrelated files."
FunctionEnd

Function DirectoryPageLeave
  Call ValidateInstallDir
  ${If} $DirValid != 1
    MessageBox MB_OK|MB_ICONSTOP "$DirError"
    Abort
  ${EndIf}
FunctionEnd

Function CheckVcRuntime
  StrCpy $HasVcRuntime 0
  ; Note: makensis produces a 32-bit installer binary, so on 64-bit Windows
  ; $WINDIR\Sysnative accesses native 64-bit System32 instead of SysWOW64.
  ${If} "${APP_ARCH}" == "x64"
    ${If} ${RunningX64}
      IfFileExists "$WINDIR\Sysnative\vcruntime140.dll" 0 +3
      IfFileExists "$WINDIR\Sysnative\vcruntime140_1.dll" 0 +2
      StrCpy $HasVcRuntime 1
    ${Else}
      IfFileExists "$SYSDIR\vcruntime140.dll" 0 +3
      IfFileExists "$SYSDIR\vcruntime140_1.dll" 0 +2
      StrCpy $HasVcRuntime 1
    ${EndIf}
  ${Else}
    IfFileExists "$SYSDIR\vcruntime140.dll" 0 +2
    StrCpy $HasVcRuntime 1
  ${EndIf}
FunctionEnd

Function DetectArduinoCli
  StrCpy $ArduinoCliPath ""
  ReadEnvStr $0 "ARDUINO_CLI"
  ${If} $0 != ""
    IfFileExists "$0" 0 +3
    StrCpy $ArduinoCliPath "$0"
    Return
  ${EndIf}

  SearchPath $0 "arduino-cli.exe"
  ${If} $0 != ""
    IfFileExists "$0" 0 +3
    StrCpy $ArduinoCliPath "$0"
    Return
  ${EndIf}

  StrCpy $0 "$LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
  IfFileExists "$0" 0 +3
  StrCpy $ArduinoCliPath "$0"
  Return

  StrCpy $0 "$LOCALAPPDATA\Programs\arduino-ide\resources\app\lib\backend\resources\arduino-cli.exe"
  IfFileExists "$0" 0 +3
  StrCpy $ArduinoCliPath "$0"
  Return

  StrCpy $0 "$PROGRAMFILES64\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
  IfFileExists "$0" 0 +3
  StrCpy $ArduinoCliPath "$0"
  Return

  StrCpy $0 "$PROGRAMFILES\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
  IfFileExists "$0" 0 +3
  StrCpy $ArduinoCliPath "$0"
  Return
FunctionEnd

Function EnsureAppNotRunning
  IfFileExists "$INSTDIR\${APP_EXE}" 0 done
  retry:
  ClearErrors
  FileOpen $0 "$INSTDIR\${APP_EXE}" a
  IfErrors locked unlocked
  unlocked:
  FileClose $0
  Goto done
  locked:
  IfSilent 0 prompt
  DetailPrint "Error: ${APP_EXE} is currently running. Close it and re-run the installer."
  SetErrorLevel 2
  Abort
  prompt:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${APP_NAME} appears to be running from:$\r$\n$INSTDIR$\r$\n$\r$\nClose ${APP_NAME} and click Retry to continue." IDRETRY retry
  Abort
  done:
FunctionEnd

Function .onInit
  SetShellVarContext current
  ${If} "${APP_ARCH}" == "x64"
    ${IfNot} ${RunningX64}
      MessageBox MB_OK|MB_ICONSTOP "This ${APP_NAME} build requires 64-bit Windows (x64)." /SD IDOK
      Abort
    ${EndIf}
    SetRegView 64
  ${EndIf}

  StrCpy $IsUpgrade 0
  StrCpy $IsOwnedInstall 0
  ReadRegStr $PrevDir HKCU "${UNINSTALL_REG_KEY}" "InstallLocation"
  ReadRegStr $PrevVer HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion"
  ${If} $PrevVer != ""
    StrCpy $IsUpgrade 1
    ; Do NOT overwrite $INSTDIR here: InstallDirRegKey already restores the prior
    ; InstallDir while letting NSIS preserve an explicit /D=<path> override.
    ; (NSIS strips /D= from $CMDLINE before .onInit runs.)
  ${EndIf}

  Call CheckVcRuntime
  Call DetectArduinoCli
FunctionEnd

Section "${APP_NAME} (required)" SecApp
  SectionIn RO
  SetShellVarContext current
  ${If} "${APP_ARCH}" == "x64"
    SetRegView 64
  ${EndIf}

  ; Validate target folder before opening, deleting, or writing any file (covers silent /S /D= too).
  Call ValidateInstallDir
  ${If} $DirValid != 1
    DetailPrint "Error: $DirError"
    IfSilent +2 0
      MessageBox MB_OK|MB_ICONSTOP "$DirError"
    SetErrorLevel 3
    Abort
  ${EndIf}

  ; Never overwrite an unrelated Uninstall.exe.
  ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
  ${AndIf} $IsOwnedInstall != 1
    DetailPrint "Error: Refusing to overwrite an unrelated Uninstall.exe in $INSTDIR."
    IfSilent +2 0
      MessageBox MB_OK|MB_ICONSTOP "Refusing to overwrite an existing Uninstall.exe in:$\r$\n$INSTDIR"
    SetErrorLevel 4
    Abort
  ${EndIf}

  ; For verified in-place upgrades, ensure app is closed and require old uninstaller to succeed.
  ${If} $IsOwnedInstall == 1
    Call EnsureAppNotRunning
    DetailPrint "Upgrading ${APP_NAME} from version $PrevVer to ${APP_VERSION}."
    DetailPrint "User projects in $APPDATA\${APP_NAME}\workspace will be preserved."
    ${IfNot} ${FileExists} "$INSTDIR\Uninstall.exe"
      DetailPrint "Error: Existing installation is missing Uninstall.exe in $INSTDIR. Aborting upgrade."
      IfSilent +2 0
        MessageBox MB_OK|MB_ICONSTOP "Existing ${APP_NAME} installation in $INSTDIR is missing Uninstall.exe. Aborting upgrade without modifying files."
      SetErrorLevel 5
      Abort
    ${EndIf}
    DetailPrint "Removing previous application files..."
    ClearErrors
    ExecWait '"$INSTDIR\Uninstall.exe" /S _?=$INSTDIR' $0
    IfErrors uninstall_failed
    ${If} $0 != 0
      Goto uninstall_failed
    ${EndIf}
    Goto uninstall_ok
    uninstall_failed:
    DetailPrint "Error: Previous uninstaller failed (exit code $0). Aborting upgrade without modifying files."
    IfSilent +2 0
      MessageBox MB_OK|MB_ICONSTOP "Could not remove the previous ${APP_NAME} version (exit code $0).$\r$\n$\r$\nClose any running instance and retry. No new files were written."
    SetErrorLevel 5
    Abort
    uninstall_ok:
  ${ElseIf} $IsUpgrade == 1
    DetailPrint "Note: A previous ${APP_NAME} ($PrevVer) remains at: $PrevDir"
  ${EndIf}

  SetOutPath "$INSTDIR"
  !include "${INSTALL_FILES_NSH}"

  ; Write ownership marker read by future upgrades and uninstalls.
  WriteINIStr "$INSTDIR\${INSTALL_MARKER}" "${APP_ID}" "AppId" "${APP_ID}"
  WriteINIStr "$INSTDIR\${INSTALL_MARKER}" "${APP_ID}" "Version" "${APP_VERSION}"

  StrCpy $IconPath "$INSTDIR\${APP_EXE}"
  IfFileExists "$INSTDIR\resources\bench\windows-icon.ico" 0 +2
  StrCpy $IconPath "$INSTDIR\resources\bench\windows-icon.ico"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${APP_REG_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${APP_REG_KEY}" "Version" "${APP_VERSION}"

  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayIcon" "$IconPath"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoRepair" 1
  !ifdef ESTIMATED_SIZE_KB
    WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "EstimatedSize" ${ESTIMATED_SIZE_KB}
  !endif

  DetailPrint "User projects are stored at: $APPDATA\${APP_NAME}\workspace"
  ${If} $HasVcRuntime == 1
    DetailPrint "[OK] Visual C++ 2015-2022 runtime DLLs detected."
  ${Else}
    DetailPrint "[WARNING] Visual C++ 2015-2022 Redistributable (x64) was not detected."
    DetailPrint "          If the simulator fails to start (missing vcruntime140.dll / 0xC0000135), run:"
    DetailPrint "          winget install Microsoft.VCRedist.2015+.x64"
    IfSilent +2 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Visual C++ 2015-2022 Redistributable (x64) was not detected (vcruntime140.dll / vcruntime140_1.dll).$\r$\n$\r$\nIf ${APP_NAME} reports a missing DLL when starting, install it with:$\r$\nwinget install Microsoft.VCRedist.2015+.x64"
  ${EndIf}

  ${If} $ArduinoCliPath != ""
    DetailPrint "[OK] Arduino CLI detected: $ArduinoCliPath"
    DetailPrint "     For Arduino C++ select esp32:esp32, esp8266:esp8266 or arduino:avr. See WINDOWS.md."
  ${Else}
    DetailPrint "[INFO] Arduino CLI was not detected (optional)."
    DetailPrint "       The 3D bench, circuit simulation and bundled MicroPython work offline without it."
    DetailPrint "       Arduino sketches require Arduino CLI and the matching board core."
    DetailPrint "       winget install ArduinoSA.CLI"
    DetailPrint "       See WINDOWS.md for ESP32, ESP8266 and AVR core setup."
  ${EndIf}
SectionEnd

Section "Start Menu shortcut" SecStartMenu
  SetShellVarContext current
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$IconPath" 0
  IfFileExists "$INSTDIR\WINDOWS.md" 0 +2
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\Windows Setup Guide.lnk" "$INSTDIR\WINDOWS.md"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$IconPath" 0
SectionEnd

Section "Desktop shortcut" SecDesktop
  SetShellVarContext current
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$IconPath" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecApp} "Installs ${APP_NAME}, the bundled Electron runtime, simulator engine, ROMs, examples, and bundled Arduino libraries."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecStartMenu} "Adds ${APP_NAME} and Uninstall shortcuts to the current user's Start Menu."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "Adds an ${APP_NAME} shortcut to the current user's Desktop."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function un.onInit
  SetShellVarContext current
  ${If} "${APP_ARCH}" == "x64"
    SetRegView 64
  ${EndIf}
FunctionEnd

Function un.EnsureAppNotRunning
  IfFileExists "$INSTDIR\${APP_EXE}" 0 done
  retry:
  ClearErrors
  FileOpen $0 "$INSTDIR\${APP_EXE}" a
  IfErrors locked unlocked
  unlocked:
  FileClose $0
  Goto done
  locked:
  IfSilent 0 prompt
  DetailPrint "Error: ${APP_EXE} is currently running. Close it and re-run uninstall."
  SetErrorLevel 2
  Abort
  prompt:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${APP_NAME} appears to be running from:$\r$\n$INSTDIR$\r$\n$\r$\nClose ${APP_NAME} and click Retry to uninstall." IDRETRY retry
  Abort
  done:
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  ${If} "${APP_ARCH}" == "x64"
    SetRegView 64
  ${EndIf}

  ; Refuse to uninstall from a directory that lacks our ownership marker.
  StrCpy $1 ""
  ${If} ${FileExists} "$INSTDIR\${INSTALL_MARKER}"
    ReadINIStr $1 "$INSTDIR\${INSTALL_MARKER}" "${APP_ID}" "AppId"
  ${EndIf}
  ${If} $1 != "${APP_ID}"
    DetailPrint "Error: $INSTDIR does not appear to be a managed ${APP_NAME} installation (missing ${INSTALL_MARKER})."
    IfSilent +2 0
      MessageBox MB_OK|MB_ICONSTOP "Cannot uninstall from $INSTDIR because the ${APP_NAME} install marker is missing."
    SetErrorLevel 3
    Abort
  ${EndIf}

  Call un.EnsureAppNotRunning

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\Windows Setup Guide.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  ; Per-file generated manifest removes only installer-owned files and empty directories.
  !include "${UNINSTALL_FILES_NSH}"

  Delete "$INSTDIR\${INSTALL_MARKER}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"
  DeleteRegKey HKCU "${APP_REG_KEY}"

  ; User projects and user-installed libraries are intentionally preserved.
  DetailPrint "User projects preserved in: $APPDATA\${APP_NAME}\workspace"
SectionEnd
