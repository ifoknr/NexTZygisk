import { exec, fullScreen } from './kernelsu.js'
import { kitInit } from '../kit/kit.js'
import tool from '../tool.js'
import { getLanguage } from './rz.js'

/* INFO: KernelSU (and managers that copy its WebUI API) serve the window insets themselves at
           this address. Elsewhere the request goes out to the network, so it is added here
           instead of as a render-blocking <link>; until it loads, kit.css falls back to
           env(safe-area-inset-*). */
const insetsCSS = document.createElement('link')
insetsCSS.rel = 'stylesheet'
insetsCSS.href = 'https://mui.kernelsu.org/internal/insets.css'
document.head.appendChild(insetsCSS)

/* INFO: Restore text direction for RTL languages on startup, not only on language change. */
const savedLanguage = getLanguage()
document.getElementById('main_html').setAttribute('dir', /^(ar|fa|he|ur)_/.test(savedLanguage) ? 'rtl' : 'ltr')
document.getElementById('main_html').setAttribute('data-font', /^vi_/.test(savedLanguage) ? 'roboto' : '')
document.getElementById('main_html').setAttribute('lang', savedLanguage.replace('_', '-'))

/* INFO: Theme (13 palettes x light/dark/AMOLED/system), background, stickers and icons
           all come from the shared design kit. */
kitInit(tool)

let ConfigState = {}
try {
  ConfigState = JSON.parse(localStorage.getItem('/ReZygisk/webui_config') || '{}')
} catch {}


if (!ConfigState.disableFullscreen) fullScreen(true)

if (ConfigState.enableSystemFont) {
  const headTag = document.getElementsByTagName('head')[0]
  const styleTag = document.createElement('style')
  styleTag.id = 'font-tag'
  headTag.appendChild(styleTag)
  styleTag.innerHTML = `
    :root {
      --kit-font: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif
    }`
}

/* INFO: This code are meant to load the link with any card have credit-link attribute inside it */
document.addEventListener('click', async (event) => {
  const getLink = event.target.closest('[credit-link]')?.getAttribute('credit-link')
  if (!getLink || typeof getLink !== 'string') return;

  /* INFO: Without a working exec (or if am fails), open the link in the WebView instead. */
  const openCmd = await exec(`am start -a android.intent.action.VIEW -d https://${getLink}`).catch(() => null)

  if (!openCmd || openCmd.errno !== 0) return window.open(`https://${getLink}`, "_blank", 'toolbar=0,location=0,menubar=0')
}, false)
