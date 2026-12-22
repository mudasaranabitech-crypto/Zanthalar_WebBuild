"""Prepare the active Unity export, without stale files from older builds."""
from pathlib import Path
import gzip
import hashlib
import os
import shutil
import sys

from webgl_startup import patch_framework, patch_loader, version_index

source = Path.cwd()
output = Path(sys.argv[1])
html = (source / 'index.html').read_text(encoding='utf-8')
revision = os.environ.get('GITHUB_SHA') or (sys.argv[2] if len(sys.argv) > 2 else '')
versioned_html, names = version_index(html, revision)
files = [Path('index.html')] + [Path('Build') / name for name in names]
output.mkdir(parents=True, exist_ok=False)
for directory in ('TemplateData', 'StreamingAssets'):
    folder = source / directory
    if folder.exists():
        files.extend(path.relative_to(source) for path in folder.rglob('*') if path.is_file())
for relative in files:
    original = source / relative
    if not original.is_file():
        raise SystemExit(f'Missing build asset: {relative}')
    with original.open('rb') as stream:
        if stream.read(80).startswith(b'version https://git-lfs.github.com/spec/v1'):
            raise SystemExit(f'Git LFS did not download {relative}')
    target = output / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    if relative == Path('index.html'):
        target.write_text(versioned_html, encoding='utf-8', newline='\n')
    elif relative.name.endswith('.loader.js'):
        target.write_text(patch_loader(original.read_text(encoding='utf-8')), encoding='utf-8', newline='\n')
    elif relative.name.endswith('.framework.js'):
        target.write_text(patch_framework(original.read_text(encoding='utf-8')), encoding='utf-8', newline='\n')
    else:
        shutil.copyfile(original, target)
    if target.suffix in ('.data', '.wasm', '.js'):
        gzip_path = target.with_name(target.name + '.gz')
        with target.open('rb') as stream, gzip.open(gzip_path, 'wb', compresslevel=5) as compressed:
            shutil.copyfileobj(stream, compressed)
        if target.suffix == '.wasm':
            # Send the compressed bytes without HTTP Content-Encoding so byte ranges can be retried.
            shutil.copyfile(gzip_path, target.with_suffix('.wasm.pack'))
        # Unity's data payload already contains compressed assets. Keep a second copy only
        # when gzip saves at least 10% in transfer size.
        if target.suffix == '.data' and gzip_path.stat().st_size * 10 >= target.stat().st_size * 9:
            gzip_path.unlink()
with (output / 'release.sha256').open('w', encoding='utf-8', newline='\n') as manifest:
    for path in sorted(output.rglob('*')):
        if path.is_file() and path.name != 'release.sha256':
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                while chunk := stream.read(1024 * 1024):
                    digest.update(chunk)
            manifest.write(f'{digest.hexdigest()}  {path.relative_to(output).as_posix()}\n')
