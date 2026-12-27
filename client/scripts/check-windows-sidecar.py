"""Check the actual packaged Windows sidecar (not a JS mock or its launcher)."""
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile


def version_info(exe):
    # Read the same PE strings as Explorer without launching the image.
    script = ('(Get-Item -LiteralPath $env:SIDECAR_EXE).VersionInfo | '
              'Select-Object FileDescription, ProductName | ConvertTo-Json -Compress')
    result = subprocess.check_output(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                                     env={**os.environ, 'SIDECAR_EXE': str(exe)}, timeout=30,
                                     creationflags=subprocess.CREATE_NO_WINDOW)
    return json.loads(result)


def verify(exe):
    # Read only the PE header, not the whole Bun image. GUI subsystem prevents automatic console allocation.
    with exe.open('rb') as image:
        if image.read(2) != b'MZ':
            raise ValueError('expected a Windows executable')
        image.seek(0x3c)
        pe, = struct.unpack('<I', image.read(4))
        image.seek(pe)
        if image.read(4) != b'PE\0\0':
            raise ValueError('invalid PE signature')
        image.seek(pe + 24 + 68)
        subsystem, = struct.unpack('<H', image.read(2))
        if subsystem != 2:  # IMAGE_SUBSYSTEM_WINDOWS_GUI
            raise ValueError(f'{exe.name}: expected windowless subsystem (2), found {subsystem}')
    if sys.platform != 'win32':
        return
    expected = 'Pipaya Canary Server' if exe.name.startswith('pipaya-canary-') else 'Pipaya Server'
    info = version_info(exe)
    if (info.get('FileDescription'), info.get('ProductName')) != (expected, expected):
        raise ValueError(
            f'{exe.name}: expected FileDescription and ProductName {expected!r}, found {info!r}')
    folder = Path(__file__).resolve().parents[2] / 'tmp'
    folder.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        # Unprivileged fixture: initialize is local; this test never contacts a server or reads a real profile.
        lease = Path(temp) / 'fixture.json'
        lease.write_text(json.dumps({'url': 'http://127.0.0.1:1', 'authorization': 'synthetic'}))
        env = {**os.environ, 'PIPAYA_ACP_BRIDGE_LEASE': str(lease)}
        env.pop('BUN_BE_BUN', None)
        req = {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {
            'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'test', 'version': '1'}}}
        # Same launch as the CLI: pipes and NO windowsHide, no shell. Also ensure the GUI build serves the
        # request before EOF: a child that needs its stdin closed before replying is not a working MCP server.
        with subprocess.Popen([str(exe), '--acp-bridge-proxy'], env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8') as proc:
            from threading import Timer
            deadline = Timer(30, proc.kill)
            deadline.start()
            try:
                proc.stdin.write(json.dumps(req) + '\n')
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                if reply.get('id') != 1 or reply.get('result', {}).get('serverInfo', {}).get('name') != 'pipaya':
                    raise ValueError('compiled MCP helper did not initialize')
                proc.stdin.close()
                if proc.wait(timeout=10) != 0:
                    raise ValueError('compiled MCP helper did not exit cleanly on EOF')
            finally:
                deadline.cancel()
                if proc.poll() is None:
                    proc.kill()


if __name__ == '__main__':
    verify(Path(sys.argv[1]).resolve())
    print('PASS: windowless Windows sidecar')
