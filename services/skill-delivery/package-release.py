"""Promote reviewed 0.1.0 archives to buyer-facing 0.1.1, preserving code bytes."""
import argparse, datetime, hashlib, json, pathlib, re, shutil, subprocess, tempfile, zipfile
ROOT = pathlib.Path(__file__).resolve().parent
SOURCE = {
 'verified-build-loop':'ca4b9243ca8092b5038ca5d15255cba3fd60b6f27270f0b37a079d648062c1bd',
 'evidence-completion-gate':'cb71b4b8ada58a6a65a134ebaf2a8ff1cb2e47a8cea4c0574f764695ea16bebe',
 'guarded-recipe-learning':'a12251e402c60494ebeb94bdfaf7845623ebfc1515b8938efbccc29072076cc0',
 'compounding-engine-bundle':'a05d44c8d7037ce0386a3a6b482513de483a9ae504a0ac608222a9e9c99a9122'}
def sha(b): return hashlib.sha256(b).hexdigest()
def run(args, cwd):
    p=subprocess.run(args,cwd=cwd,capture_output=True,text=True,encoding='utf-8',timeout=120)
    if p.returncode: raise RuntimeError(p.stdout+p.stderr)
    return (p.stdout+p.stderr).replace(str(cwd),'<package>')
def main(source):
    node=shutil.which('node')
    if not node: raise RuntimeError('Node 24+ required')
    out=ROOT/'packages'; out.mkdir(exist_ok=True)
    report=[]
    for product, expected in SOURCE.items():
        raw=(source/f'{product}-0.1.0.zip').read_bytes()
        if sha(raw)!=expected: raise RuntimeError('Unreviewed input archive')
        with tempfile.TemporaryDirectory() as temp:
            work=pathlib.Path(temp)
            with zipfile.ZipFile(source/f'{product}-0.1.0.zip') as z:
                for name in z.namelist():
                    p=pathlib.PurePosixPath(name)
                    if p.is_absolute() or '..' in p.parts or p.parts[0]!=product: raise RuntimeError('Invalid member')
                z.extractall(work)
            root=work/product
            run(['python','verify-package.py'],root)
            (root/'MARKET-DRAFT.md').unlink()
            readme='''# Verified skills package 0.1.1

Requirements: Node 24+; Python 3.11+ for manifest verification. No npm install.

1. Verify the ZIP SHA-256 against the marketplace delivery response and public catalog.
2. Extract into a new folder and run `python verify-package.py`.
3. Run `node --test test/loop.test.mjs`.
4. Run `node examples/compound-demo.mjs` for the offline two-task demonstration.
5. Read SKILL.md and LOOP.md before connecting any real executor.

The singles share the same engine and tests, with different operating guides.
The bundle contains all three guides. Buy the bundle instead of all three singles.
MIT license: keep and reuse the source after downloading; retain its license notice.
Payment buys delivery of this exact version, not exclusivity, a hosted coding agent,
an installation service, a support SLA, guaranteed outcomes or future updates.
Each marketplace call is a new charge. Save your downloaded archive for reuse.
The temporary download link lasts one hour; fetch it promptly. A failed download
should be reported through the marketplace dispute/support route with its receipt.

The manifest detects changes; it is not a signature or vendor identity proof.
Included code is unchanged from the reviewed 0.1.0 engine. Version 0.1.1 updates
packaging and buyer documentation and reruns the included offline tests.
The receipt describes only the local fixture environment in which it was measured.
'''
            (root/'README.md').write_text(readme,encoding='utf-8')
            loop=(root/'LOOP.md').read_text(encoding='utf-8').replace('0.1.0','0.1.1').replace('services/build-backbone/','')
            a=loop.index('Runtime/DevDesk work208'); b=loop.index('Production deployment,',a)
            loop=loop[:a]+'''Production integration must reuse the host runtime's existing work ID, bind an
authenticated scoped grant and reserve its execution receipt before dispatch.
Map completion to a verifier-owned result. Do not mirror task titles into another
queue. This package supplies a local engine, not that production integration.

'''+loop[b:]
            (root/'LOOP.md').write_text(loop,encoding='utf-8')
            logs=run([node,'--test','--test-reporter=tap','test/loop.test.mjs'],root)
            if not re.search(r'# tests 29\b',logs) or not re.search(r'# fail 0\b',logs): raise RuntimeError('Test evidence missing')
            (root/'proof/tests.tap').write_text(logs,encoding='utf-8')
            (root/'proof/demo.txt').write_text(run([node,'examples/compound-demo.mjs'],root),encoding='utf-8')
            receipt={'version':'0.1.1','utc':datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'node':run([node,'--version'],root).strip(),'source_archive_sha256':expected,'code_change':'none; packaging/docs only',
              'tests':29,'failed':0,'environment':'local Windows offline Node fixtures',
              'not_proven':['hostile-plugin isolation','production Runtime dispatch','signed production attestations','business outcomes'],
              'source':{str(p.relative_to(root)).replace('\\','/'):sha(p.read_bytes()) for p in (root/'src').iterdir() if p.is_file()}}
            (root/'proof/receipt.json').write_text(json.dumps(receipt,indent=2)+'\n',encoding='utf-8')
            files={p.relative_to(root).as_posix():sha(p.read_bytes()) for p in sorted(root.rglob('*')) if p.is_file() and p.name!='MANIFEST.json'}
            (root/'MANIFEST.json').write_text(json.dumps({'name':product,'version':'0.1.1','files':files},indent=2)+'\n',encoding='utf-8')
            run(['python','verify-package.py'],root)
            dest=out/f'{product}-0.1.1.zip'
            if dest.exists(): raise RuntimeError('Refusing to overwrite a release')
            with zipfile.ZipFile(dest,'w',zipfile.ZIP_DEFLATED) as z:
                for p in sorted(root.rglob('*')):
                    if p.is_file(): z.write(p,(pathlib.Path(product)/p.relative_to(root)).as_posix())
            report.append({'id':product,'file':dest.name,'sha256':sha(dest.read_bytes()),'bytes':dest.stat().st_size,'source_archive_sha256':expected})
    (out/'release.json').write_text(json.dumps({'version':'0.1.1','packages':report},indent=2)+'\n',encoding='utf-8',newline='\n')
    print(json.dumps(report,indent=2))
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--source',required=True,type=pathlib.Path);main(p.parse_args().source)
