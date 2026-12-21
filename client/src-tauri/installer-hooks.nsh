!include "LogicLib.nsh"
!include "Win\RestartManager.nsh"

; Older updaters can exit without stopping their bundled server. Don't touch
; running processes if this installation's file is already writable.
!macro WaitForBundledServer
  Push $0
  Push $1
  StrCpy $1 0
  pipaya_check_server:
    IfFileExists "$INSTDIR\pipaya-server.exe" 0 pipaya_server_done
    ; GENERIC_WRITE, FILE_SHARE_READ like extraction, OPEN_EXISTING (never truncate).
    StrCpy $0 "$INSTDIR\pipaya-server.exe"
    System::Call 'kernel32::CreateFileW(w r0, i 0x40000000, i 1, p 0, i 3, i 0, p 0) p .r0'
    StrCmp $0 -1 pipaya_server_busy
    System::Call 'kernel32::CloseHandle(p r0)'
    Goto pipaya_server_done
  pipaya_server_busy:
    ; Give the exiting app a moment, then ask Windows to release this exact
    ; file, not every server with the same name. Retry for a late restart.
    ${If} $1 = 2
    ${OrIf} $1 = 25
      !insertmacro RestartManager_ShutdownFile "$INSTDIR\pipaya-server.exe" $0
      DetailPrint "Bundled server shutdown: $0"
    ${EndIf}
    ${If} $1 >= 50
      ; Don't start copying a partial update or offer to skip the server.
      Abort "Could not release $INSTDIR\pipaya-server.exe"
    ${EndIf}
    Sleep 200
    IntOp $1 $1 + 1
    Goto pipaya_check_server
  pipaya_server_done:
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro WaitForBundledServer
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro WaitForBundledServer
!macroend
