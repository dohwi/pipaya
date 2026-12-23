!include "LogicLib.nsh"

; Compiled Bun helpers (ACP adapters and bridge proxies) run the same image
; and can outlive the app. Restart Manager can return 350 without stopping
; them. Match the full image path, not the process name or the parent tree.
!macro StopBundledImages
  System::Store S
  StrCpy $0 "$INSTDIR\pipaya-server.exe"
  ; Snapshot up to 16384 DWORD process IDs. A missed process is safe: the
  ; caller retries the write probe and never extracts over a locked file.
  System::Alloc 65536
  Pop $1
  StrCmp $1 0 pipaya_stop_done
  System::Call 'kernel32::K32EnumProcesses(p r1, i 65536, *i .r2) i .r3'
  StrCmp $3 1 0 pipaya_free_ids
  pipaya_next_pid:
    IntCmp $2 0 pipaya_free_ids pipaya_free_ids
    IntOp $2 $2 - 4
    IntPtrOp $3 $1 + $2
    System::Call '*$3(i .r4)'
    ; QUERY_LIMITED_INFORMATION | TERMINATE. Keep one handle from query
    ; through termination so PID reuse cannot target a different process.
    System::Call 'kernel32::OpenProcess(i 0x1001, i 0, i r4) p .r5'
    StrCmp $5 0 pipaya_next_pid
    System::Call 'kernel32::QueryFullProcessImageNameW(p r5, i 0, w .r6, *i ${NSIS_MAX_STRLEN}) i .r7'
    StrCmp $7 1 0 pipaya_close_image
    System::Call 'kernel32::CompareStringOrdinal(w r0, i -1, w r6, i -1, i 1) i .r7'
    StrCmp $7 2 0 pipaya_close_image
    System::Call 'kernel32::TerminateProcess(p r5, i 1) i .r7'
    DetailPrint "Bundled server PID $4 stop: $7"
  pipaya_close_image:
    System::Call 'kernel32::CloseHandle(p r5)'
    Goto pipaya_next_pid
  pipaya_free_ids:
    System::Free $1
  pipaya_stop_done:
  System::Store L
!macroend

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
    ; Allow normal shutdown first, then retry once for a late restart.
    ${If} $1 = 5
    ${OrIf} $1 = 25
      !insertmacro StopBundledImages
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
