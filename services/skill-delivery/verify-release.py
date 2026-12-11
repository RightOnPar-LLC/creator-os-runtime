"""Verify the shipped ZIP and every member against its pinned manifest."""
import hashlib, json, pathlib, tempfile, zipfile, subprocess
root=pathlib.Path(__file__).resolve().parent
release=json.loads((root/'packages/release.json').read_text())
for entry in release['packages']:
    archive=root/'packages'/entry['file']
    raw=archive.read_bytes()
    assert hashlib.sha256(raw).hexdigest()==entry['sha256'] and len(raw)==entry['bytes'], entry['id']
    with tempfile.TemporaryDirectory() as directory:
        base=pathlib.Path(directory)
        with zipfile.ZipFile(archive) as z:
            assert len(z.namelist())==len(set(z.namelist())), 'duplicate members'
            for name in z.namelist():
                p=pathlib.PurePosixPath(name)
                assert not p.is_absolute() and '..' not in p.parts and p.parts[0]==entry['id'], 'unsafe member'
            z.extractall(base)
        installed=base/entry['id']
        result=subprocess.run(['python','verify-package.py'],cwd=installed,capture_output=True,timeout=30)
        assert result.returncode==0, 'manifest rejected'
        manifest=json.loads((installed/'MANIFEST.json').read_text())
        assert manifest['version']==release['version'], 'version mismatch'
        (installed/'src/loop.mjs').write_bytes((installed/'src/loop.mjs').read_bytes()+b'\n// negative control\n')
        result=subprocess.run(['python','verify-package.py'],cwd=installed,capture_output=True,timeout=30)
        assert result.returncode==1, 'altered package accepted'
    print(entry['id']+': archive, manifest, version and tamper rejection passed')
