import { exec, toast } from '../kernelsu.js'

import { loadNavbar, setNavbar, whichCurrentPage } from './navbar.js'
import { runMainPageTransition, runMiniPageEnter, runMiniPageLeave, runPageEnter } from './animator.js'
import { kitIcon } from '../../kit/kit.js'
import { getModuleProp, primeState } from '../rz.js'
import tool from '../../tool.js'

/* INFO: Prototypes */
import utils from './utils.js'

const moduleName = 'TreatWheel'
const head = document.getElementsByTagName('head')[0]
const miniPageRegex = /mini_(.*)_(.*)/

export const allMainPages = [
  'home',
  'modules',
  'actions',
  'settings'
]

/* INFO: Theme choice now lives on the Settings page itself (shared design kit picker). */
export const allMiniPages = [
  'mini_actions_logs',
  'mini_settings_language'
]

export const allPages = [ ...allMainPages, ...allMiniPages ]

const loadedPageView = []
/* INFO: Prevent overlapping page transitions when users tap navigation rapidly. */
let isPageTransitioning = false
/* INFO: Direct assignment would link both arrays. We do not want that. */
const sufferedUpdate = [ ...allPages ]
const pageReplacements = allPages.reduce((obj, pageId) => {
  obj[pageId] = []

  return obj
}, {})

async function loadHTML(pageId) {
  if (miniPageRegex.test(pageId)) {
    const miniPageIdData = miniPageRegex.exec(pageId)
    const parentPage = miniPageIdData[1]
    const miniPage = miniPageIdData[2]
    return fetch(`js/pages/${parentPage}/minipage/${miniPage}/index.html`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  } else {
    return fetch(`js/pages/${pageId}/index.html`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  }
}

async function hotReloadStrings(html, pageId) {
  const strings = await getStrings(pageId)
  if (!strings) return html

  pageReplacements[pageId].forEach((replacement, i) => {
    const key = replacement.key.slice(2, -2)

    const split = key.split('.')
    if (split.length === 1) {
      html = html.replace(replacement.value, strings[key])
      pageReplacements[pageId][i].value = strings[key]
    } else {
      let value = strings
      split.forEach((key) => {
        value = value[key]
      })

      html = html.replace(replacement.value, value)
      pageReplacements[pageId][i].value = value
    }
  })

  return html
}

async function solveStrings(html, pageId) {
  const strings = await getStrings(pageId)
  if (!strings) return html

  const regex = /{{(.*?)}}/g
  const matches = html.match(regex)

  if (!matches) return html

  try {
    matches.forEach((match) => {
      const key = match.slice(2, -2)

      const split = key.split('.')
      if (split.length === 1) {
        html = html.replace(match, strings[key])
        pageReplacements[pageId].push({ key: match, value: strings[key] })
      } else {
        let value = strings
        split.forEach((key) => {
          value = value[key]
        })

        html = html.replace(match, value)
        pageReplacements[pageId].push({ key: match, value: value })
      }
    })
  } catch (e) {
    toast(`Failed to load ${localStorage.getItem(`/${moduleName}/language`) || 'en_US'} strings. Entering safe mode.`)
  }

  /* INFO: Perform navbar string replacement */
  allMainPages.forEach((page) => document.getElementById(`nav_${page}_title`).innerText = strings.navbar[page])

  return html
}

async function getPageScripts(pageId) {
  if (miniPageRegex.test(pageId)) {
    const miniPageIdData = miniPageRegex.exec(pageId)
    const parentPage = miniPageIdData[1]
    const miniPage = miniPageIdData[2]
    return fetch(`js/pages/${parentPage}/minipage/${miniPage}/pageScripts`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  } else {
    return fetch(`js/pages/${pageId}/pageScripts`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  }
}

async function getPageCSS(pageId) {
  if (miniPageRegex.test(pageId)) {
    const miniPageIdData = miniPageRegex.exec(pageId)
    const parentPage = miniPageIdData[1]
    const miniPage = miniPageIdData[2]
    return await fetch(`js/pages/${parentPage}/minipage/${miniPage}/index.css`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  } else {
    return fetch(`js/pages/${pageId}/index.css`)
      .then((response) => response.text())
      .then((data) => {
        return data
      })
      .catch(() => false)
  }
}

function importPageJS(pageId) {
  if (miniPageRegex.test(pageId)) {
    const miniPageIdData = miniPageRegex.exec(pageId)
    const parentPage = miniPageIdData[1]
    const miniPage = miniPageIdData[2]
    return import(`./${parentPage}/minipage/${miniPage}/index.js`)
  } else {
    return import(`./${pageId}/index.js`)
  }
}

function isMiniPage(pageId) {
  return miniPageRegex.test(pageId)
}

function isHTMLUnused(page, pageId) {
  /* INFO: Detect whether this page DOM is currently in the prefixed/inactive state. */
  if (!page || !page.childNodes) return false

  for (const child of page.childNodes) {
    if (child.id && child.id.startsWith(`page_${pageId}:`)) return true

    if (child.classList) {
      for (const className of child.classList) {
        if (className.startsWith(`page_${pageId}:`)) return true
      }
    }
  }

  return false
}

async function initializePage(pageId, pageSpecificContent, shouldApplyHTMLChanges = true) {
  const module = await importPageJS(pageId)

  if (!sufferedUpdate.includes(pageId)) {
    pageSpecificContent.innerHTML = await hotReloadStrings(pageSpecificContent.innerHTML, pageId)
    if (shouldApplyHTMLChanges) applyHTMLChanges(pageSpecificContent, pageId)

    module.onceViewAfterUpdate()

    sufferedUpdate.push(pageId)
  }

  if (!loadedPageView.includes(pageId)) {
    pageSpecificContent.innerHTML = await solveStrings(pageSpecificContent.innerHTML, pageId)
    if (shouldApplyHTMLChanges) applyHTMLChanges(pageSpecificContent, pageId)

    module.loadOnceView()

    loadedPageView.push(pageId)
  } else if (shouldApplyHTMLChanges) {
    applyHTMLChanges(pageSpecificContent, pageId)
  }

  module.load()
  fillAppSubtitle(pageSpecificContent)
}

/* INFO: Page headers show "NextZygisk <version>" under the page title. */
let appSubtitle = tool.name
const appSubtitleReady = getModuleProp().then((prop) => {
  if (prop.version) appSubtitle = `${tool.name} ${prop.version.split(' ')[0]}`
}).catch(() => {})

function fillAppSubtitle(scope) {
  const fill = () => scope.querySelectorAll('[data-app-sub]').forEach((el) => { el.textContent = appSubtitle })

  fill()
  appSubtitleReady.then(fill)
}

function unuseHTML(page, pageId, shouldRemoveListeners = true) {
  /* INFO: Remove all event listeners from window */
  if (shouldRemoveListeners) utils.removeAllListeners()
  const pagePrefix = `page_${pageId}:`

  if (page.childNodes) page.childNodes.forEach((child) => {
    /* INFO: Append pageId to id and classes */
    if (child.id && !child.id.startsWith(pagePrefix)) child.id = `${pagePrefix}${child.id}`
    if (child.classList) {
      const newClasses = []
      /* INFO: Remember the checkbox state both ways: a marker that was only ever
                 added made a switch come back checked after it had been
                 turned off and the page was left. */
      if ('checked' in child) child.classList.toggle(`--page_loader:checked=true`, child.checked)

      for (const className of child.classList) {
        if (className.startsWith(pagePrefix)) {
          newClasses.push(className)
          continue
        }

        newClasses.push(`${pagePrefix}${className}`)
      }

      child.classList = []
      for (const className of newClasses) {
        child.classList.add(className)
      }
    }

    unuseHTML(child, pageId, false)
  })
}

/*
  INFO: Usually dynamic HTML leads to a lot of visual problems, which can vary from missing
          CSS for an extremely brief moment to a full page re-rendering. This is why every page
          is loaded up front and then we just switch between them. Home is loaded first and shown
          right away; the other pages load just after, and loadPage() waits for a page that is
          not in yet. A page's HTML, scripts list, CSS and JS are fetched in parallel.
*/
const pageLoaded = {}

async function loadOnePage(page) {
  /* INFO: The page module starts loading with its files; a failed import surfaces in initializePage. */
  const pageJS = importPageJS(page)
  pageJS.catch(() => {})
  const [ pageHTML, pageJSScripts, cssData ] = await Promise.all([ loadHTML(page), getPageScripts(page), getPageCSS(page) ])
  if (pageHTML === false) {
    toast('Error loading page')

    return false
  }

  if (pageJSScripts === false) {
    toast(`Error while loading ${page} scripts`)

    return false
  }

  const pageContent = document.getElementById('page_content')
  const pageSpecificContent = document.createElement('div')
  pageSpecificContent.id = `${page}_content`
  pageSpecificContent.innerHTML = pageHTML
  pageSpecificContent.style.display = 'none'
  if (isMiniPage(page)) pageSpecificContent.classList.add('page_loader_mini_layer')

  pageContent.appendChild(pageSpecificContent)
  /* INFO: Pages load while Home is already live: keep its listeners. */
  unuseHTML(pageSpecificContent, page, false)

  if (cssData) {
    const cssCode = document.createElement('style')
    cssCode.id = `${page}_css`
    cssCode.innerHTML = cssData
    cssCode.media = 'not all'

    head.appendChild(cssCode)
  }

  pageJSScripts.split('\n').forEach((line) => {
    if (line.length === 0) return;

    const jsCode = document.createElement('script')
    jsCode.src = line
    jsCode.type = 'module'
    jsCode.id = `${page}_js`

    const first = document.getElementsByTagName('script')[0]
    if (!first) {
      head.appendChild(jsCode)

      return;
    }

    first.parentNode.insertBefore(jsCode, first)
  })

  pageJS.then((module) => module.loadOnce())

  return true
}

function loadPages(pages) {
  return Promise.all(pages.map((page) => {
    if (!pageLoaded[page]) pageLoaded[page] = loadOnePage(page)

    return pageLoaded[page]
  }))
}

function revertHTMLUnuse(page, pageId) {
  const pagePrefix = `page_${pageId}:`

  if (page.childNodes) page.childNodes.forEach((child) => {
    /* INFO: Remove pageId from id and classes */
    if (child.id && child.id.startsWith(pagePrefix)) {
      while (child.id.startsWith(pagePrefix)) {
        child.id = child.id.slice(pagePrefix.length)
      }
    }

    if (child.classList) {
      const newClasses = []

      for (const className of child.classList) {
        let normalizedClassName = className

        while (normalizedClassName.startsWith(pagePrefix)) {
          normalizedClassName = normalizedClassName.slice(pagePrefix.length)
        }

        if (normalizedClassName.length > 0) {
          newClasses.push(normalizedClassName)
        }
      }

      child.classList = []
      for (const className of newClasses) {
        child.classList.add(className)
      }
    }

    revertHTMLUnuse(child, pageId)
  })
}

function applyHTMLChanges(page, pageId) {
  if (page.childNodes) page.childNodes.forEach((child) => {
    /* INFO: Remove pageId from id and classes */
    if (child.classList) {
      const newClasses = []

      for (const className of child.classList) {
        if (className.startsWith(`--page_loader:checked=true`)) {
          child.checked = true
        }

        newClasses.push(className)
      }

      child.classList = []
      for (const className of newClasses) {
        child.classList.add(className)
      }
    }

    applyHTMLChanges(child, pageId)
  })
}

export async function loadPage(pageId) {
  /* INFO: Ignore navigation to the same page or while another transition is still running. */
  /* INFO: A tap on a page that is still loading waits for it (only right after start). */
  if (allPages.includes(pageId) && !document.getElementById(`${pageId}_content`)) await loadPages([ pageId ])

  const currentPage = whichCurrentPage()

  if (currentPage === pageId) return false
  if (isPageTransitioning) return false

  isPageTransitioning = true

  try {
    setNavbar(pageId)

    const targetIsMiniPage = isMiniPage(pageId)
    const currentIsMiniPage = currentPage ? isMiniPage(currentPage) : false
    /* INFO: Main-to-main transitions switch CSS at animation midpoint to avoid style conflicts. */
    const isMainToMain = currentPage && !currentIsMiniPage && !targetIsMiniPage
    const pageSpecificContent = document.getElementById(`${pageId}_content`)
    const targetNeedsRevert = isHTMLUnused(pageSpecificContent, pageId)

    if (targetNeedsRevert) revertHTMLUnuse(pageSpecificContent, pageId)
    if (!isMainToMain) document.getElementById(`${pageId}_css`).media = 'all'

    if (!currentPage) {
      await initializePage(pageId, pageSpecificContent, targetNeedsRevert)
      runPageEnter(pageSpecificContent)

      return true
    }

    const currentPageContent = document.getElementById(`${currentPage}_content`)
    if (!currentIsMiniPage && targetIsMiniPage) {
      history.pushState(true, '', location.pathname)

      if (!loadedPageView.includes(pageId)) {
        /* INFO: Mini pages are bottom sheets: handle, title and a close button. */
        const minipage_header = `
          <div class="header kit-sheet-head">
            <div class="kit-sheet-handle"></div>
            <div class="kit-sheet-bar">
              <h2 id="minipage_title" class="kit-sheet-title">{{title}}</h2>
              <span class="kit-sheet-extra"></span>
              <button type="button" id="minipage_close" class="back_icon kit-iconbtn" aria-label="{{close}}">${kitIcon('x', 18)}</button>
            </div>
          </div>
        `
        pageSpecificContent.insertAdjacentHTML('afterbegin', minipage_header)
      }

      await initializePage(pageId, pageSpecificContent, targetNeedsRevert)

      const minipage_back_icon = pageSpecificContent.querySelector('.back_icon')

      let isClosing = false
      async function miniPageCloseListener(isClick) {
        if (isClosing) return true
        isClosing = true

        if (isClick) history.back()

        /* INFO: If another page was already requested (navbar/back), it owns the
                   navbar state now. Resetting it here would trigger an extra
                   history.back() and close the WebUI. */
        if (whichCurrentPage() !== pageId) return true

        const parentPage = miniPageRegex.exec(pageId)[1]
        setNavbar(parentPage)

        await runMiniPageLeave(pageSpecificContent)
        unuseHTML(pageSpecificContent, pageId, false)
        document.getElementById(`${pageId}_css`).media = 'not all'

        return true
      }

      minipage_back_icon.addEventListener('click', () => miniPageCloseListener(true), { once: true })
      window.onceTrueEvent('popstate', () => miniPageCloseListener(false))
      /* INFO: Escape closes the sheet like the close button. */
      window.onceTrueEvent('keydown', (event) => {
        if (whichCurrentPage() !== pageId) return true
        if (event.key !== 'Escape' || document.querySelector('.kit-dlg-scrim')) return false

        minipage_back_icon.click()

        return true
      })

      await runMiniPageEnter(pageSpecificContent)

      return true
    }

    if (currentIsMiniPage) {
      history.back()

      /* INFO: Leaving a mini page always closes its overlay first, then opens the target page. */
      await runMiniPageLeave(currentPageContent)
      unuseHTML(currentPageContent, currentPage)
      document.getElementById(`${currentPage}_css`).media = 'not all'

      const parentPage = miniPageRegex.exec(currentPage)[1]
      if (parentPage !== pageId && !targetIsMiniPage) {
        document.getElementById(`${parentPage}_content`).style.display = 'none'
        unuseHTML(document.getElementById(`${parentPage}_content`), parentPage, false)
        document.getElementById(`${parentPage}_css`).media = 'not all'
      }

      await initializePage(pageId, pageSpecificContent, targetNeedsRevert)

      if (targetIsMiniPage) {
        await runMiniPageEnter(pageSpecificContent)
      } else {
        runPageEnter(pageSpecificContent)
      }

      return true
    }

    const transitionDirection = allMainPages.indexOf(pageId) > allMainPages.indexOf(currentPage) ? 1 : -1

    document.getElementById(`${pageId}_css`).media = 'all'
    utils.removeAllListeners()
    await initializePage(pageId, pageSpecificContent, targetNeedsRevert)

    await runMainPageTransition(currentPageContent, pageSpecificContent, transitionDirection)

    unuseHTML(currentPageContent, currentPage, false)
    document.getElementById(`${currentPage}_css`).media = 'not all'

    return true
  } catch (error) {
    /* INFO: Keep transition errors visible without breaking future navigation attempts. */
    console.error('Page transition failed:', error)
    toast('Error while changing page.')

    return false
  } finally {
    isPageTransitioning = false

    /* INFO: The first page load has no history entry of ours to pop. */
    if (currentPage && pageId === 'home' && currentPage !== 'home')
      history.back()
    else if (pageId !== 'home' && currentPage === 'home')
      history.pushState(true, '', location.pathname)
  }
}

function getMiniPage(miniPageId) {
  return fetch(`js/pages/${whichCurrentPage()}/minipages/${miniPageId}.html`)
    .then((response) => response.text())
    .then((data) => {
      return data
    })
    .catch(() => false)
}

export async function loadMiniPage(miniPageId, unloadCb) {
  const minipage_html = await getMiniPage(miniPageId)
  if (!minipage_html) {
    toast('Error loading minipage')

    return;
  }

  const page_content = document.getElementById('page_content')
  const navbar = document.getElementById('navbar')
  const navbar_support_div = document.getElementById('navbar_support_div')

  page_content.style.transition = navbar.style.transition = 'filter 0.3s'
  page_content.style.filter = navbar.style.filter = 'blur(10px)'
  /* INFO: Not allow it to interact with the page, just click to close */
  page_content.style.pointerEvents = navbar_support_div.style.pointerEvents = 'none'

  function cleanup(isClick) {
    if (utils.isDivOrInsideDiv(event.target, 'minipage_content')) return;

    if (isClick) history.back()

    const minipage_content = document.getElementById('minipage_content')
    minipage_content.style.animation = 'fade-out 0.2s'

    page_content.style.transition = navbar.style.transition = 'filter 0.2s'
    page_content.style.filter = navbar.style.filter = null
    page_content.style.pointerEvents = navbar_support_div.style.pointerEvents = null

    setTimeout(() => {
      minipage_content.style.cssText = null
      minipage_content.innerHTML = null

      page_content.style.transition = navbar.style.transition = null
    }, 200)

    unloadCb()

    return true
  }

  window.onceTrueEvent('click', (event) => cleanup(true))
  window.onceTrueEvent('popstate', () => cleanup(false))

  const minipage_content = document.getElementById('minipage_content')
  minipage_content.style.cssText = `
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 1;
    background: none;
    animation: fade-in 0.3s;
  `

  minipage_content.innerHTML = `
    <div class="dim" style="padding: 20px; border-radius: 10px; width: 80vw;">
      <div class="dim" style="border-radius: 10px;">
        ${minipage_html}
      </div>
    </div>
  `

  history.pushState(true, '', location.pathname)
}

export async function reloadPage() {
  const pageId = whichCurrentPage()

  const pageSpecificContent = document.getElementById(`${pageId}_content`)
  pageSpecificContent.innerHTML = await solveStrings(await loadHTML(pageId), pageId)

  const module = await importPageJS(pageId)
  module.load()
  /* INFO: When reloading the page, due to the way the HTML is reloaded, the JavaScript
             listeners are lost, so we need to reapply them to ensure everything works. */
  utils.reapplyListeners()
}

const langCache = {}

function fetchLanguage(langId) {
  if (!langCache[langId]) {
    langCache[langId] = fetch(`lang/${langId}.json`)
      .then((response) => response.json())
      .catch((err) => {
        delete langCache[langId]

        throw err
      })
  }

  return langCache[langId]
}

/* INFO: Fills every key missing in a translation with the en_US value, so newly
           added strings never break pages of languages not yet translated. */
function deepMerge(base, override) {
  if (typeof base !== 'object' || base === null) return override === undefined ? base : override
  if (typeof override !== 'object' || override === null) return base

  const out = { ...base }
  for (const key of Object.keys(override)) {
    out[key] = deepMerge(base[key], override[key])
  }

  return out
}

export async function getStrings(pageId, forceDefault = false) {
  const langId = forceDefault ? 'en_US' : (localStorage.getItem(`/${moduleName}/language`) || 'en_US')

  try {
    const defaults = await fetchLanguage('en_US')
    const data = langId === 'en_US' ? defaults : deepMerge(defaults, await fetchLanguage(langId))

    return {
      ...data.pages[pageId],
      ...data.globals,
      navbar: Object.fromEntries(allPages.map((page) => [page, data.pages[page]?.title]))
    }
  } catch (err) {
    if (!forceDefault) {
      toast('Error loading strings for the selected language, loading default (en_US) strings.')

      return getStrings(pageId, true)
    }

    toast('Error loading default strings!')
    console.error(`Failed to load default strings for page ${pageId}: `, err)

    return false
  }
}

export function setLanguage(langId) {
  localStorage.setItem(`/${moduleName}/language`, langId)

  sufferedUpdate.length = 0
}

(async () => {
  /* INFO: Start the reads Home needs right away, in parallel with loading its code. */
  primeState()
  const bootLang = localStorage.getItem(`/${moduleName}/language`) || 'en_US'
  fetchLanguage('en_US').catch(() => {})
  if (bootLang !== 'en_US') fetchLanguage(bootLang).catch(() => {})

  await loadPages([ 'home' ])

  await loadPage('home')
  loadNavbar()

  /* INFO: The rest loads once Home's cards are on screen (or after 3 s at the latest). */
  let restStarted = false
  const loadRest = () => {
    if (restStarted) return
    restStarted = true

    setTimeout(() => loadPages(allPages), 0)
  }
  window.addEventListener('nz:home-shown', loadRest, { once: true })
  setTimeout(loadRest, 3000)
})()

/* INFO: Global error handling to catch any unhandled errors and log them to a file for debugging purposes. */
window.addEventListener('error', function (event) {
  toast('An error occurred. See log file.')

  console.error('Unhandled error:', event.error)

  writeErrorLog(`Error: ${event.message}\n\n${event.error?.stack}`)
})

window.addEventListener('unhandledrejection', function (event) {
  toast('An error occurred. See log file.')

  console.error('Unhandled promise rejection:', event.reason)

  writeErrorLog(`Error (Unhandled Rejection): ${event.reason}\n\n${event.reason?.stack}`)
})

/* INFO: An error message can hold quotes, $ or backticks. Passing it base64-encoded keeps
           the shell from running any of it. */
function writeErrorLog(text) {
  exec(`echo '${btoa(unescape(encodeURIComponent(text)))}' | base64 -d > /data/adb/rezygisk/webui_error.log`)
}

window.addEventListener('popstate', async () => {
  if (history.state !== null) return;

  await loadPage('home')
})
