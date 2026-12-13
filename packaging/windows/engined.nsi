; Per-user Windows installer: no administrator, like `engined install` itself.
; Built by packaging/windows/build.sh from the same folder the release zips:
;   makensis -DVERSION=0.6.0 -DVIVERSION=0.6.0 -DSRCDIR=<folder> -DOUTFILE=<setup.exe> engined.nsi

Unicode true
ManifestDPIAware true

!ifndef VERSION | VIVERSION | SRCDIR | OUTFILE
  !error "pass -DVERSION, -DVIVERSION, -DSRCDIR and -DOUTFILE (see packaging/windows/build.sh)"
!endif

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define EXE "engined.exe"
!define SETTINGS_LNK "$SMPROGRAMS\engined settings.lnk"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\engined"

Name "engined"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\engined"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show
BrandingText "engined ${VERSION}"

VIProductVersion "${VIVERSION}.0"
VIFileVersion "${VIVERSION}.0"
VIAddVersionKey "ProductName" "engined"
VIAddVersionKey "CompanyName" "Rethunk Tech"
VIAddVersionKey "FileDescription" "engined installer"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Rethunk Tech"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_TEXT "engined starts at every logon and is running now.$\r$\n$\r$\nengined settings (in the Start menu) opens the config UI in your browser; keep its window open while you use it."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_PARAMETERS "--configsvc --open"
!define MUI_FINISHPAGE_RUN_TEXT "Open engined settings"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Windows will not replace a running exe. The logon task is ended by name; an open settings window is the
; user's to close, so the install or uninstall waits and asks rather than killing it.
!macro engined.waitUnlocked
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    ${Do}
      StrCpy $R1 0
      ${Do}
        ClearErrors
        FileOpen $R0 "$INSTDIR\${EXE}" a
        ${IfNot} ${Errors}
          FileClose $R0
          ${Break}
        ${EndIf}
        IntOp $R1 $R1 + 1
        Sleep 500
      ${LoopUntil} $R1 >= 10
      ${If} $R1 < 10
        ${Break}
      ${EndIf}
      ${IfNot} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "engined is still running. Close any engined settings window, then click Retry." /SD IDCANCEL IDRETRY`
        Abort "engined is still running."
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend

Section
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    DetailPrint "Stopping the running engined"
    nsExec::ExecToLog 'schtasks.exe /end /tn engined'
    Pop $0
  ${EndIf}
  !insertmacro engined.waitUnlocked

  SetOutPath "$INSTDIR"
  File /r "${SRCDIR}/*"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortcut "${SETTINGS_LNK}" "$INSTDIR\${EXE}" "--configsvc --open" "$INSTDIR\${EXE}" 0 SW_SHOWMINIMIZED "" "Open the engined config UI in your browser"

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "engined"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Rethunk Tech"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "https://github.com/Rethunk-Tech/engined"
  WriteRegStr HKCU "${UNINST_KEY}" "HelpLink" "https://github.com/Rethunk-Tech/engined/issues"
  WriteRegStr HKCU "${UNINST_KEY}" "URLUpdateInfo" "https://github.com/Rethunk-Tech/engined/releases"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"

  ; Registers the per-user logon task and starts the door; its one elevated step (the agent loopback exemption)
  ; asks through UAC, and declining it still leaves engined installed and running.
  DetailPrint "Starting engined at logon"
  nsExec::ExecToLog '"$INSTDIR\${EXE}" install'
  Pop $0
  ${If} $0 != 0
    DetailPrint "engined install exited $0: run $\"$INSTDIR\${EXE}$\" install in a terminal to see why"
  ${EndIf}
SectionEnd

Section "Uninstall"
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    nsExec::ExecToLog '"$INSTDIR\${EXE}" uninstall'
    Pop $0
  ${EndIf}
  !insertmacro engined.waitUnlocked

  ; Only what the installer put here: the folder may be one the user chose. The config in %APPDATA%\engined and
  ; the state in %LOCALAPPDATA%\engined stay, so a reinstall picks up where this left off.
  Delete "$INSTDIR\${EXE}"
  Delete "$INSTDIR\config.example.toml"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\HUMANS.md"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  RMDir /r "$INSTDIR\engines"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"

  Delete "${SETTINGS_LNK}"
  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
