#!/usr/bin/env python3
"""Generates kit/themes.css and kit/themes.js from kit/themes.json.

themes.json is the single color source of the shared design kit (13 themes, each with
a light and a dark palette). Run this after editing it, then refresh the manifest:

  python3 .github/scripts/kit-gen-themes.py <path/to/webroot/kit>
  sh .github/scripts/kit-check.sh <path/to/webroot/kit> --update
"""
import json
import os
import sys

TOKENS = ['bg', 'sc', 'sh', 'line', 'on', 'onv', 'p', 'op', 'pc', 'opc', 'e', 'oe', 'ec', 'oec', 'warn',
          'inv', 'oninv', 'scrim', 'hero', 'hero2', 'onhero', 'onhero2', 'herochip', 'gop']


def main():
    kit = sys.argv[1] if len(sys.argv) > 1 else 'webroot/kit'
    themes = json.load(open(os.path.join(kit, 'themes.json'), encoding='utf-8'))

    css = ['/* GENERATED from themes.json by kit-gen-themes.py. Do not edit by hand. */']
    for i, theme in enumerate(themes):
        for mode in ('light', 'dark'):
            c = theme[mode]
            sel = ':root[data-kit-theme="%s"][data-kit-mode="%s"]' % (theme['id'], mode)
            # INFO: The first theme is also the fallback when no theme attribute is set yet.
            if i == 0:
                sel += ',\n:root:not([data-kit-theme])[data-kit-mode="%s"]' % mode
            body = ';'.join('--k-%s:%s' % (k, c[k]) for k in TOKENS)
            css.append('%s{%s}' % (sel, body))
    open(os.path.join(kit, 'themes.css'), 'w', encoding='utf-8').write('\n'.join(css) + '\n')

    # INFO: The picker only needs names and the three preview colors of each mode.
    slim = [dict(id=t['id'], ar=t['ar'], en=t['en'],
                 light=dict(p=t['light']['p'], sc=t['light']['sc'], bg=t['light']['bg']),
                 dark=dict(p=t['dark']['p'], sc=t['dark']['sc'], bg=t['dark']['bg'])) for t in themes]
    js = ('/* GENERATED from themes.json by kit-gen-themes.py. Do not edit by hand. */\n'
          'export const KIT_THEMES = ' + json.dumps(slim, ensure_ascii=False, separators=(',', ':')) + '\n')
    open(os.path.join(kit, 'themes.js'), 'w', encoding='utf-8').write(js)

    print('%d themes -> themes.css, themes.js' % len(themes))


if __name__ == '__main__':
    main()
