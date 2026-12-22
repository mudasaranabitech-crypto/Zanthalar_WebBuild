"""Adjust published Unity startup without changing the exported player files."""
from pathlib import Path
import re

BUILD_URL = re.compile(r'(buildUrl \+ "/)([^"/]+)(")')


def version_index(html, revision):
    if not re.fullmatch(r'[0-9a-f]{40}', revision):
        raise ValueError('Pass the full WebBuild commit or set GITHUB_SHA')
    names = [match[2] for match in BUILD_URL.finditer(html)]
    if not names:
        raise ValueError('Could not find active Unity build paths in index.html')
    versioned = BUILD_URL.sub(
        lambda match: f'{match[1]}{match[2]}?v={revision}{match[3]}',
        html,
    )
    return versioned, names


def patch_loader(loader):
    # Unity 6.4 routes the data response through this helper. Leave other assets on its normal path.
    fetch_call = 'n(m[t],{method:"GET",companyName:m.companyName,'
    data_callback = 'a.then(function(t){var e=new TextDecoder'
    if loader.count(fetch_call) != 1 or loader.count(data_callback) != 1:
        raise ValueError('Unity loader signature changed. Revalidate the WebGL data download adapter.')
    loader = loader.replace(fetch_call, (
        '(function(url,options){return window.zanthalarFetchData(url,options)'
        '.then(function(response){return m.readBodyWithProgress(response,options.onProgress,'
        'options.enableStreamingDownload)})})(m[t],{method:"GET",companyName:m.companyName,'
    ))
    loader = loader.replace(data_callback, (
        'a.then(function(t){if(!t){m.abortHandler("Game data download was interrupted. '
        'Reload the page to continue; the parts already downloaded are kept.");return}var e=new TextDecoder'
    ))
    adapter = Path(__file__).with_name('webgl-data-download.js').read_text(encoding='utf-8')
    return adapter + '\n' + loader


def patch_framework(framework):
    fetch_call = 'fetch(binaryFile,{credentials:"same-origin"})'
    if framework.count(fetch_call) != 2:
        raise ValueError('Unity framework signature changed. Revalidate the WebAssembly download adapter.')
    return framework.replace(fetch_call, 'window.zanthalarFetchWasm(binaryFile,{credentials:"same-origin"})')
