"""Exercise the actual NSIS hook with multiple running copies of the Bun image."""
from contextlib import ExitStack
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
'''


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


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[2] / 'tmp'
    root.mkdir(exist_ok=True)
    nsis = shutil.which('makensis') or Path(os.environ['ProgramFiles(x86)']) / 'NSIS/makensis.exe'
    with tempfile.TemporaryDirectory(dir=root) as temp:
        check(Path(temp), nsis, shutil.which('bun.exe'))
    print('PASS: Windows installer lock recovery')
