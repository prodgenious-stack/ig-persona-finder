#!/bin/zsh
set -eu
cd -- "${0:A:h}"
/usr/bin/python3 - <<'PYTHON'
"""Apply the four-file 0.1.4 to 0.1.5 update to the existing unpacked extension."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
import shutil

expected = {
    "content.js": [
        "be23c12b2865a94283fa76afb3d03ed119a67327fda9b5a788d39f71348de5b4",
        "6df428583222ef1ac5dcb27b9698ae1b36890c14a934c08fe9ae8837aa182ed6"
    ],
    "dashboard.js": [
        "583bd971bfef7aac65cd9b04c49e84af11650c8fca9f627747d061bf34c026e3",
        "bbe34c0f0cf01b44ee0f2b1fd6c554b372e8dc4908fd1239b1effe0b3d67b4e8"
    ],
    "lib/ig.js": [
        "992355d1b26380bf02ecb12825d1877daa20f64a3d1301b78fab7b448a6f6a39",
        "7102358530c4ed7d0544a31391520d2f25a188e3c98e397d519bad541a995e87"
    ],
    "manifest.json": [
        "846cfc604e7698db1807e5807e221e6862f1fbd586ffd3189f0202f30522b846",
        "317a9133922b71bbff666e52650ef13601d378988cccbae56e1054bcc5c5b20f"
    ]
}
root = Path.home() / 'instagram Like automaiton'
target = root / 'extension'
source = Path('extension')

def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def update():
    if not target.is_dir() or target.is_symlink() or (target/'lib').is_symlink():
        raise SystemExit(f"Cannot find the original extension at {target}. No files changed.")
    pending = []
    for name, (old, new) in expected.items():
        path = target/name
        if not path.is_file() or path.is_symlink() or digest(path) not in (old,new):
            raise SystemExit(f"Unexpected version or local changes in {path}. No files changed.")
        if not (source/name).is_file() or digest(source/name) != new:
            raise SystemExit(f"Missing or damaged update file {name}. Extract the full ZIP and try again.")
        if digest(path) != new:
            pending.append(name)
    if not pending:
        print("IG Persona Finder 0.1.5 is already in place.")
        return
    backup = Path(mkdtemp(prefix='backup-before-0.1.5-',dir=root))
    print(f"Backup of affected files: {backup}")
    with TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp)
        for name in pending:
            for folder in (backup,stage):
                (folder/name).parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(target/name,backup/name)
            shutil.copyfile(source/name,stage/name)
            if digest(stage/name)!=expected[name][1] or digest(backup/name)!=expected[name][0]:
                raise SystemExit("File changed during setup. No update applied.")
        installed=[]
        try:
            for name in pending:
                if digest(target/name)!=expected[name][0]:
                    raise RuntimeError(f"File changed during setup: {name}")
                (stage/name).replace(target/name)
                installed.append(name)
            if any(digest(target/name)!=new for name,(_,new) in expected.items()):
                raise RuntimeError('Verification failed.')
        except BaseException:
            for name in reversed(installed):
                shutil.copy2(backup/name, target/name)
            raise
    print('Installed IG Persona Finder 0.1.5 in the original folder.')

update()
print("Reload IG Persona Finder at chrome://extensions. Refresh the Instagram tab, reopen the dashboard, and resume the saved run.")
PYTHON
