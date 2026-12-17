#!/bin/zsh
set -eu
cd -- "${0:A:h}"
/usr/bin/python3 - <<'PYTHON'
"""Apply the 0.1.6 update to the existing unpacked extension."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
import shutil

expected = {
    "content.js": [
        [
            "1cdc6561011cb36f4ccc76959345c5b6cd1a5e1d5ff5f712c97797e4d2fcfd2e",
            "6df428583222ef1ac5dcb27b9698ae1b36890c14a934c08fe9ae8837aa182ed6"
        ],
        "55e52de039e3a02e13cd37daf16c9ff7092fd8274b3f416b837d192d34142e8e"
    ],
    "dashboard.html": [
        [
            "8f3e8099679353489a29daac7b87380b02f57f35f9cf00957e87a9c04cf6a5a5"
        ],
        "82df456806f569c0f20290fb808003b09792ea1389a93950fff633a6f3bee0a0"
    ],
    "dashboard.js": [
        [
            "8c0025a89218866c55772518e43837020f55b1d0d0640050963f503092e6f8fd",
            "bbe34c0f0cf01b44ee0f2b1fd6c554b372e8dc4908fd1239b1effe0b3d67b4e8"
        ],
        "e44792620ed3d861652a208a5484b8e70d149323709c8a74f3d0bcad1aed2535"
    ],
    "lib/leads.js": [
        [
            "b44fb68e4793a9bff8c3ec6db1ad8c798de319b55eec0a7ce3b1ed8b4f0f9973",
            "f42f811d024cd78674a22f69b42855905887e50867046bf5341e680938b1e47f"
        ],
        "d306d885ee3d16266d5868af739bfdde624b3feaa16fcac7af6f6c1f45ed88b6"
    ],
    "lib/pipeline.js": [
        [
            "136985a1401dec25f2f3f4c1a8105b9dbd209e2b4741a1d075187964137467c8",
            "3da96df9984f5c96a2a472a240d65fa48fbaf047d6e5aef8f6e324b96302250a"
        ],
        "ccd0159dbbddfde1b0a4def5d18f8f5a7a058499d69c80737a49d2081511552b"
    ],
    "lib/store.js": [
        [
            "0273e599e2211665f33f93abe49a7de860174b66a6f4405c50dde4e45096f486",
            "8d743e48bb10ed78091c0c16704473305be78ed359e1ea44ecbf0881c681f3e3"
        ],
        "4e9146939dda7c797a9f5412989e2b83dc2c52f71ce9583cd843a3cb7d5226bc"
    ],
    "manifest.json": [
        [
            "317a9133922b71bbff666e52650ef13601d378988cccbae56e1054bcc5c5b20f"
        ],
        "676c78efc08e2f17cbac94ac57def0fce2aa7b8b224ef7fcfb39e44fd5d1a081"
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
    original = {}
    for name, (old, new) in expected.items():
        path = target/name
        if not path.is_file() or path.is_symlink() or digest(path) not in (*old,new):
            raise SystemExit(f"Unexpected version or local changes in {path}. No files changed.")
        if not (source/name).is_file() or digest(source/name) != new:
            raise SystemExit(f"Missing or damaged update file {name}. Extract the full ZIP and try again.")
        if digest(path) != new:
            original[name] = digest(path)
            pending.append(name)
    if not pending:
        print("IG Persona Finder 0.1.6 is already in place.")
        return
    backup = Path(mkdtemp(prefix='backup-before-0.1.6-',dir=root))
    print(f"Backup of affected files: {backup}")
    with TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp)
        for name in pending:
            for folder in (backup,stage):
                (folder/name).parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(target/name,backup/name)
            shutil.copyfile(source/name,stage/name)
            if digest(stage/name)!=expected[name][1] or digest(backup/name)!=original[name]:
                raise SystemExit("File changed during setup. No update applied.")
        installed=[]
        try:
            for name in pending:
                if digest(target/name)!=original[name]:
                    raise RuntimeError(f"File changed during setup: {name}")
                (stage/name).replace(target/name)
                installed.append(name)
            if any(digest(target/name)!=new for name,(_,new) in expected.items()):
                raise RuntimeError('Verification failed.')
        except BaseException:
            for name in reversed(installed):
                shutil.copy2(backup/name, target/name)
            raise
    print('Installed IG Persona Finder 0.1.6 in the original folder.')

update()
print("Reload IG Persona Finder at chrome://extensions. Refresh the Instagram tab, reopen the dashboard, and start a new Strata run.")
PYTHON
