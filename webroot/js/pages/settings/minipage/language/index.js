import { exec, toast } from '../../../../kernelsu.js'
import { escapeHTML } from '../../../../rz.js'
import { kitIcon } from '../../../../../kit/kit.js'

import { loadPage, setLanguage, reloadPage } from '../../../pageLoader.js'

// async function _setNewThemeIcon() {
//   const back_icon = document.getElementById('sp_lang_close')
//   const sys_theme = localStorage.getItem('/ReZygisk/theme')
//   if (!sys_theme) return;
//   if (sys_theme == 'light') {
//     back_icon.classList.add('light_icon_mode')
//   }
//   if (back_icon.classList.contains('light_icon_mode')) {
//     back_icon.classList.remove('light_icon_mode')
//   }
// }

async function _getLanguageData(lang_file) {
  return fetch(`lang/${lang_file}`)
    .then((response) => response.json())
    .then((data) => {
      return data
    })
    .catch(() => false)
}

/* INFO: One shared read of the language list and names ([ file, data ] pairs). Opening the
           sheet waits for it, so the sheet never opens empty; a failed read shows a toast
           and is tried again next time. */
let listPromise = null

export function languageList() {
  if (listPromise) return listPromise

  listPromise = (async () => {
    const langListCmd = await exec('/system/bin/ls /data/adb/modules/rezygisk/webroot/lang')
    if (langListCmd.errno !== 0) {
      toast('Error getting language list!')

      return null
    }

    const langList = langListCmd.stdout.split('\n').map((lang) => lang.trim()).filter((lang) => /^[a-zA-Z_-]+\.json$/.test(lang))
    if (langList.length === 0) {
      toast('No languages found!')

      return null
    }

    /* INFO: Read the names too, so the sheet has every row the moment it opens. */
    const languages = (await Promise.all(langList.map(async (langCode) => [ langCode, await _getLanguageData(langCode) ])))
      .filter(([ , langData ]) => langData && typeof langData.langName === 'string')
    if (languages.length === 0) {
      toast('Error getting language list!')

      return null
    }

    return languages
  })().catch(() => {
    toast('Error getting language list!')

    return null
  }).then((list) => {
    if (!list) listPromise = null

    return list
  })

  return listPromise
}

export async function loadOnce() {
  await languageList()
}

function currentLanguage() {
  return localStorage.getItem('/TreatWheel/language') || 'en_US'
}

function markCurrent() {
  const current = currentLanguage()

  document.querySelectorAll('#lang_list [lang-data]').forEach((option) => {
    if (!option.classList.contains('nz_option')) return

    option.setAttribute('aria-checked', option.getAttribute('lang-data').replace('.json', '') === current ? 'true' : 'false')
  })
}

export async function loadOnceView() {
  const languages = await languageList()
  if (!languages) return

  const lang_list_buf = languages
    .map(([ langCode, langData ], i) => {
      const code = langCode.replace('.json', '')

      return `
        <div lang-data="${escapeHTML(langCode)}" class="nz_option kit-row" role="radio" tabindex="0" aria-checked="false">
          <span class="nz_lang_badge" translate="no">${escapeHTML(code.split('_')[0].toUpperCase())}</span>
          <span class="kit-row-body">
            <span class="kit-row-title" translate="no"><bdi>${escapeHTML(langData.langName)}</bdi></span>
            <span class="kit-row-desc kit-mono"><bdi>${escapeHTML(code)}</bdi></span>
          </span>
          <span class="nz_radio">${kitIcon('check', 14)}</span>
        </div>
      `
    })

  document.getElementById('lang_list').innerHTML = `<div class="kit-list kit-rim" role="radiogroup" style="background: var(--k-bg);">${lang_list_buf.join('')}</div>`

  /* INFO: The page loader does not await this function, so load() may run before
             the list exists. Mark the current language here too. */
  markCurrent()
}

export async function onceViewAfterUpdate() {

}

export async function load() {
  markCurrent()

  document.addEventListener('click', async function langButtonListener(event) {
    const option = event.target.closest('[lang-data]')
    const getLangLocate = option?.getAttribute('lang-data')
    const main_html = document.getElementById('main_html')
    if (!getLangLocate || typeof getLangLocate !== 'string') return

    document.removeEventListener('click', langButtonListener)

    /* INFO: Strip .json from the end of the filename */
    setLanguage(getLangLocate.replace('.json', ''))
    markCurrent()

    main_html.setAttribute('dir', /^(ar|fa|he|ur)_/.test(getLangLocate) ? 'rtl' : 'ltr')
    main_html.setAttribute('data-font', /^vi_/.test(getLangLocate) ? 'roboto' : '')
    main_html.setAttribute('lang', getLangLocate.replace('.json', '').replace('_', '-'))

    loadPage('settings')

    reloadPage()
  }, false)
}
