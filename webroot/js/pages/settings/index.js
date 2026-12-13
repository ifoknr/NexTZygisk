import { loadPage } from '../pageLoader.js'
import { getStrings } from '../pageLoader.js'
import utils from '../utils.js'
import { fullScreen } from '../../kernelsu.js'
import { kitGetMode, kitSetMode, kitThemePicker } from '../../../kit/kit.js'
import { getRefreshInterval, haptic, setConfig } from '../../rz.js'
import { languageList } from './minipage/language/index.js'

function _renderMode() {
  const current = kitGetMode()

  document.querySelectorAll('#rz_mode [data-mode]').forEach((button) => {
    button.setAttribute('aria-pressed', button.getAttribute('data-mode') === current ? 'true' : 'false')
  })
}

function _renderRefreshInterval() {
  const current = String(getRefreshInterval())

  document.querySelectorAll('#rz_refresh_interval [data-interval]').forEach((button) => {
    button.setAttribute('aria-pressed', button.getAttribute('data-interval') === current ? 'true' : 'false')
  })
}

/* INFO: Shows the name of the current language on its row. */
async function _renderLanguageName() {
  const el = document.getElementById('rz_lang_name')
  if (!el) return

  const langId = localStorage.getItem('/TreatWheel/language') || 'en_US'

  try {
    const data = await fetch(`lang/${langId}.json`).then((response) => response.json())
    el.textContent = data.langName || langId
  } catch {
    el.textContent = langId
  }
}

function _writeState(ConfigState) {
  return localStorage.setItem('/ReZygisk/webui_config', JSON.stringify(ConfigState))
}

export async function loadOnce() {

}

export async function loadOnceView() {

}

export async function onceViewAfterUpdate() {

}

export async function load() {
  let ConfigState = {
    disableFullscreen: false,
    enableSystemFont: false
  }

  let webui_config = localStorage.getItem('/ReZygisk/webui_config')

  if (!webui_config) {
    localStorage.setItem('/ReZygisk/webui_config', JSON.stringify(ConfigState))
  } else {
    ConfigState = JSON.parse(webui_config)
  }

  const strings = await getStrings('settings')

  /* INFO: Mode (light, dark, AMOLED, system) and the 13 color themes, both applied at once
             and remembered. */
  _renderMode()
  utils.addListener(document.getElementById('rz_mode'), 'click', (event) => {
    const mode = event.target.closest('[data-mode]')?.getAttribute('data-mode')
    if (!mode) return

    haptic()
    kitSetMode(mode)
    _renderMode()
  })

  /* INFO: The header toggle changes the mode too, keep the segmented control in sync. */
  utils.addListener(window, 'kit:theme', () => _renderMode())

  if (strings) kitThemePicker(document.getElementById('rz_theme_picker'), strings.colors)

  _renderLanguageName()

  _renderRefreshInterval()
  utils.addListener(document.getElementById('rz_refresh_interval'), 'click', (event) => {
    const interval = event.target.closest('[data-interval]')?.getAttribute('data-interval')
    if (interval === null || interval === undefined) return

    haptic()
    /* INFO: Re-read the config so we never clobber keys written by other switches. */
    ConfigState = { ...ConfigState, ...setConfig({ refreshInterval: Number(interval) }) }
    _renderRefreshInterval()
  })

  utils.addListener(document.getElementById('lang_page_toggle'), 'click', async () => {
    haptic()
    /* INFO: Right after start the list may still be loading: open the sheet once it is in.
               On failure languageList() has shown a toast and the sheet stays closed. */
    if (!(await languageList())) return

    loadPage('mini_settings_language')
  })

  const rz_webui_fullscreen_switch = document.getElementById('rz_webui_fullscreen_switch')
  /* INFO: The saved setting decides, in both directions */
  rz_webui_fullscreen_switch.checked = !!ConfigState.disableFullscreen

  utils.addListener(rz_webui_fullscreen_switch, 'change', () => {
    haptic()
    /* INFO: This is swapped, as it meant to disable the fullscreen */
    ConfigState.disableFullscreen = rz_webui_fullscreen_switch.checked
    _writeState(ConfigState)

    fullScreen(!ConfigState.disableFullscreen)
  })

  const rz_webui_font_switch = document.getElementById('rz_webui_font_switch')
  rz_webui_font_switch.checked = !!ConfigState.enableSystemFont

  utils.addListener(rz_webui_font_switch, 'change', () => {
    haptic()
    ConfigState.enableSystemFont = rz_webui_font_switch.checked

    if (ConfigState.enableSystemFont) {
      const headTag = document.getElementsByTagName('head')[0]
      const styleTag = document.createElement('style')

      styleTag.id = 'font-tag'
      headTag.appendChild(styleTag)
      styleTag.innerHTML = `
        :root {
          --kit-font: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif
        }`
    } else {
      const fontTag = document.getElementById('font-tag')
      if (fontTag) fontTag.remove()
    }

    _writeState(ConfigState)
  })
}
