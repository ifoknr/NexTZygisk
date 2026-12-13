#!/usr/bin/env python3
# INFO: Compares every WebUI translation with en_US.json, and lang/index.json with the files. A key that en_US.json does not
#         have is an error (it is never shown). A missing key is only reported: the WebUI
#         shows the English text for it.
import json
import sys
from pathlib import Path


def keys(node, prefix=''):
    out = set()
    for key, value in node.items():
        if isinstance(value, dict): out |= keys(value, f'{prefix}{key}.')
        else: out.add(f'{prefix}{key}')

    return out


lang_dir = Path(sys.argv[1] if len(sys.argv) > 1 else 'webroot/lang')
base = keys(json.loads((lang_dir / 'en_US.json').read_text(encoding='utf-8')))

failed = False

# INFO: index.json is the language picker's list: every translation, with its langName.
index = json.loads((lang_dir / 'index.json').read_text(encoding='utf-8'))
files = {}
for path in sorted(lang_dir.glob('*.json')):
    if path.name == 'index.json': continue

    files[path.stem] = json.loads(path.read_text(encoding='utf-8')).get('langName')

if index != files:
    print('::error file=' + str(lang_dir / 'index.json') + '::does not match the language files; expected:')
    print(json.dumps(files, ensure_ascii=False, indent=2))
    failed = True

for path in sorted(lang_dir.glob('*.json')):
    if path.name in ('en_US.json', 'index.json'): continue

    try:
        current = keys(json.loads(path.read_text(encoding='utf-8')))
    except ValueError as err:
        print(f'::error file={path}::invalid JSON: {err}')
        failed = True

        continue

    orphan = sorted(current - base)
    missing = len(base - current)

    for key in orphan:
        print(f'::error file={path}::key not in en_US.json: {key}')
    if orphan: failed = True

    print(f'{path.name}: {len(base) - missing}/{len(base)} strings translated')

sys.exit(1 if failed else 0)
