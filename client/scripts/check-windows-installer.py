"""Exercise the actual NSIS hook with multiple running copies of the Bun image."""
from contextlib import ExitStack
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


HARNESS = r'''
Unicode true
Name "pipaya lock test"
OutFile "probe.exe"
RequestExecutionLevel user
SilentInstall silent
!include "hooks.nsh"
Section
  StrCpy $INSTDIR "$EXEDIR\installed copy"
  WriteUninstaller "$EXEDIR\remove.exe"
  !insertmacro NSIS_HOOK_PREINSTALL
  FileOpen $0 "$INSTDIR\pipaya-server.exe" w
  IfErrors failed
  FileWrite $0 "updated"
  FileClose $0
  Goto done
  failed:
    Abort
  done:
SectionEnd
Section Uninstall
  !insertmacro NSIS_HOOK_PREUNINSTALL
SectionEnd
'''


def drop_debug_privilege():
    """CI runs elevated, and SeDebugPrivilege opens any process. Children inherit the reduced token."""
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi32 = ctypes.WinDLL('advapi32', use_last_error=True)

    class Privileges(ctypes.Structure):
        _fields_ = [('count', wintypes.DWORD), ('luid', wintypes.DWORD * 2), ('attributes', wintypes.DWORD)]

    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    token = wintypes.HANDLE()
    # TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY
    if not advapi32.OpenProcessToken(wintypes.HANDLE(kernel32.GetCurrentProcess()), 0x28, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        state = Privileges(count=1, attributes=0)
        if not advapi32.LookupPrivilegeValueW(None, 'SeDebugPrivilege', ctypes.byref(state.luid)):
            raise ctypes.WinError(ctypes.get_last_error())
        # A token without the privilege is fine: deny_access checks the result.
        if not advapi32.AdjustTokenPrivileges(token, False, ctypes.byref(state), 0, None, None):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel32.CloseHandle(token)


def deny_access(proc):
    """Make a process refuse to be opened, like a server that another logon session started."""
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi32 = ctypes.WinDLL('advapi32', use_last_error=True)
    descriptor = ctypes.c_void_p()
    # An empty DACL grants nothing. Popen's own handle keeps its access, so cleanup still works.
    if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW('D:P', 1, ctypes.byref(descriptor), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not advapi32.SetKernelObjectSecurity(wintypes.HANDLE(int(proc._handle)), 4, descriptor):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel32.LocalFree(descriptor)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    handle = kernel32.OpenProcess(0x1001, False, proc.pid)
    error = ctypes.get_last_error()
    if handle:
        kernel32.CloseHandle(wintypes.HANDLE(handle))
    if handle or error != 5:
        raise RuntimeError(f'process can still be opened (error {error})')


def uninstall(folder, target):
    """Run only the uninstall hook. `_?=` keeps it in this process; it must come last and unquoted."""
    return subprocess.run(f'"{folder / 'remove.exe'}" /S _?={target.parent}', cwd=folder, timeout=30).returncode


def check_unstoppable(folder, target, bun):
    drop_debug_privilege()
    shutil.copyfile(bun, target)
    aside = lambda: list(target.parent.glob(target.name + '.*.old'))
    with ExitStack() as stack:
        proc = stack.enter_context(subprocess.Popen(
            [target, '-e', 'setInterval(() => {}, 1000)'], cwd=folder, creationflags=subprocess.CREATE_NO_WINDOW))
        stack.callback(proc.kill)
        deny_access(proc)
        if uninstall(folder, target) != 2 or aside():
            raise RuntimeError('uninstall did not stop at a running server')
        subprocess.run([folder / 'probe.exe'], cwd=folder, check=True, timeout=30)
        if target.read_bytes() != b'updated' or proc.poll() is not None:
            raise RuntimeError('image of a server that cannot be stopped was not replaced')
        if len(aside()) != 1:
            raise RuntimeError('locked image was not moved aside')
        if uninstall(folder, target) != 2:
            raise RuntimeError('uninstall ignored a running server that was moved aside')
    subprocess.run([folder / 'probe.exe'], cwd=folder, check=True, timeout=30)
    if aside():
        raise RuntimeError('old image was not removed by the next install')
    if uninstall(folder, target) != 0:
        raise RuntimeError('uninstall failed without a running server')


def check(folder, compiler, bun):
    target = folder / 'installed copy' / 'pipaya-server.exe'
    other = folder / 'other' / target.name
    for exe in (target, other):
        exe.parent.mkdir()
        shutil.copyfile(bun, exe)
    shutil.copyfile(Path(__file__).resolve().parents[1] / 'src-tauri/installer-hooks.nsh', folder / 'hooks.nsh')
    (folder / 'probe.nsi').write_text(HARNESS)
    subprocess.run([compiler, '/V2', 'probe.nsi'], cwd=folder, check=True, timeout=30)
    with ExitStack() as stack:
        processes = []
        for exe in (target, target, other, bun):
            proc = stack.enter_context(subprocess.Popen(
                [exe, '-e', 'setInterval(() => {}, 1000)'], cwd=folder, creationflags=subprocess.CREATE_NO_WINDOW))
            stack.callback(proc.kill)
            processes.append(proc)
        subprocess.run([folder / 'probe.exe'], cwd=folder, check=True, timeout=30)
        if target.read_bytes() != b'updated' or any(p.wait(timeout=5) != 1 for p in processes[:2]):
            raise RuntimeError('locked image was not replaced')
        if any(p.poll() is not None for p in processes[2:]):
            raise RuntimeError('unrelated Bun or another installation was stopped')
    check_unstoppable(folder, target, bun)


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[2] / 'tmp'
    root.mkdir(exist_ok=True)
    nsis = shutil.which('makensis') or Path(os.environ['ProgramFiles(x86)']) / 'NSIS/makensis.exe'
    with tempfile.TemporaryDirectory(dir=root) as temp:
        check(Path(temp), nsis, shutil.which('bun.exe'))
    print('PASS: Windows installer lock recovery')
