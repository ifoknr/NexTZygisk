import { whichCurrentPage } from '../navbar.js'
import { getStrings, loadPage } from '../pageLoader.js'
import utils from '../utils.js'
import { kitDialog, kitIcon } from '../../../kit/kit.js'
import { queryDaemonInfo, runTool, toolsHTML } from '../../tools.js'
import {
  MONITOR_STATE,
  copyText,
  escapeHTML,
  detectHidingModules,
  formatDuration,
  getDeviceInfo,
  getInstalledModules,
  getZygiskModules,
  isUmountDisabled,
  getModuleProp,
  getState,
  haptic,
  overallStatus,
  startPolling,
  summarizeState,
  timeAgo
} from '../../rz.js'

let lastUpdate = 0
let lastDevice = {}
let deviceLoaded = false
let zygiskPending = false
let lastVersion = null
let installedModules = null
let zygiskModules = null
let umountDisabled = false
let stopPolling = () => {}
let tickerTimer = null
let refreshing = false

function isActive() {
  return whichCurrentPage() === 'home'
}

function fill(template, values) {
  return String(template || '').replace(/\{(\w+)\}/g, (_, key) => (values[key] !== undefined ? values[key] : ''))
}

function modulesText(count, strings) {
  return count === 1 ? strings.hero.module : fill(strings.hero.modules, { count })
}

function monitorLabel(state, strings) {
  switch (state) {
    case MONITOR_STATE.TRACING: return { text: strings.components.tracing, tone: 'ok' }
    case MONITOR_STATE.STOPPING: return { text: strings.components.stopping, tone: 'warn' }
    case MONITOR_STATE.STOPPED: return { text: strings.components.stopped, tone: 'warn' }
    case MONITOR_STATE.EXITING: return { text: strings.components.exited, tone: 'err' }
    default: return { text: strings.unknown, tone: '' }
  }
}

const TONE_CLASS = { ok: '', warn: 'is-warn', err: 'is-err', muted: 'is-mute', '': 'is-mute' }

/* INFO: One list row: icon box, title, description and a status badge. Rows with an
           action are buttons and show a chevron. */
function tile({ label, value, hint, tone, iconName, action, isolate = false }) {
  const tag = action ? 'button type="button"' : 'div'
  const iconTone = tone === 'err' ? 'is-err' : (tone === 'ok' || tone === 'warn') ? '' : 'is-mute'

  return `
    <${tag} class="kit-row" ${action ? `data-action="${action}"` : ''}>
      <span class="kit-ibox ${iconTone}">${iconName ? kitIcon(iconName) : ''}</span>
      <span class="kit-row-body">
        <span class="kit-row-title">${isolate ? `<bdi>${escapeHTML(label)}</bdi>` : escapeHTML(label)}</span>
        ${hint ? `<span class="kit-row-desc">${escapeHTML(hint)}</span>` : ''}
      </span>
      ${value ? `<span class="kit-badge ${TONE_CLASS[tone || '']}" dir="${/^[\d\s/.,·:+-]+$/.test(value) ? 'ltr' : 'auto'}">${escapeHTML(value)}</span>` : ''}
      ${action ? kitIcon('chevron-right', 18, 'kit-chev') : ''}
    </${action ? 'button' : 'div'}>
  `
}

function renderHero(summary, status, strings) {
  const hero = document.getElementById('home_hero')
  if (!hero) return

  hero.setAttribute('data-status', status)

  const titles = {
    ok: strings.status.ok,
    partial: strings.status.partially,
    down: strings.status.notWorking,
    unknown: strings.unknown
  }
  const icons = { ok: 'circle-check', partial: 'alert', down: 'circle-x', unknown: 'circle-question' }
  const title = document.getElementById('home_status_title')
  title.innerHTML = `${kitIcon(icons[status], 22)}<span>${escapeHTML(titles[status])}</span>`

  const sub = document.getElementById('home_status_sub')
  if (!summary.known) {
    sub.textContent = strings.hero.noState
  } else {
    sub.textContent = fill(strings.hero.injected, { working: summary.working, expected: summary.expected })
  }

  const pills = []
  if (summary.known) pills.push(`<span class="kit-hero-chip">${escapeHTML(modulesText(summary.modules.length, strings))}</span>`)
  if (summary.root) pills.push(`<span class="kit-hero-chip" translate="no">${escapeHTML(summary.root === 'Multiple' ? strings.rootImpls.multiple : summary.root)}</span>`)
  /* INFO: The version is shown in the page header next to the update time. */

  document.getElementById('home_status_pills').innerHTML = pills.join('')
}

const STATUS_TONE = {
  working: 'ok',
  partial: 'warn',
  notLoaded: 'err',
  disabled: 'muted',
  removal: 'err',
  pending: 'warn',
  unknown: 'muted'
}

function hueOf(text) {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0

  return Math.abs(hash) % 360
}

/* INFO: Wide screens only (hidden by CSS on phones). */
function renderHeroStats(summary, strings) {
  const container = document.getElementById('home_hero_stats')
  if (!container) return

  if (!summary.known) {
    container.innerHTML = ''

    return
  }

  const installed = zygiskModules ? zygiskModules.filter((mod) => mod.status !== 'disabled' && mod.status !== 'removal') : null
  const working = installed ? installed.filter((mod) => mod.status === 'working').length : summary.modules.length

  const stats = [
    [ strings.hero.zygotes, `${summary.working} / ${summary.expected}` ],
    [ strings.components.modules, installed ? `${working} / ${installed.length}` : String(working) ],
    [ strings.device.uptime, lastDevice.uptime ? formatDuration(lastDevice.uptime, strings) : null ]
  ].filter(([ , value ]) => value)

  container.innerHTML = stats.map(([ label, value ]) => `
    <span class="kit-hero-chip"><span>${escapeHTML(label)}</span><b dir="ltr" class="kit-num">${escapeHTML(value)}</b></span>
  `).join('')
}

function renderModulesOverview(modStrings) {
  const container = document.getElementById('home_modules')
  if (!container || !modStrings || zygiskModules === null) return

  if (zygiskModules.length === 0) {
    container.innerHTML = `
      <div class="kit-empty"><b>${escapeHTML(modStrings.notAvaliable)}</b><span>${escapeHTML(modStrings.emptyHint)}</span></div>
    `

    return
  }

  container.innerHTML = zygiskModules.map((mod) => {
    const tone = STATUS_TONE[mod.status] || 'muted'
    const faded = mod.status === 'disabled' || mod.status === 'removal'

    return `
      <button type="button" class="kit-row" data-action="modules">
        <span class="kit-ibox ${faded ? 'is-mute' : TONE_CLASS[tone]}">${kitIcon('puzzle')}</span>
        <span class="kit-row-body">
          <span class="kit-row-title"><bdi>${escapeHTML(mod.name)}</bdi></span>
          <span class="kit-row-desc kit-mono"><bdi>${escapeHTML(mod.id)}</bdi></span>
        </span>
        <span class="kit-badge ${TONE_CLASS[tone]}">${escapeHTML(modStrings.status[mod.status] || mod.status)}</span>
      </button>
    `
  }).join('')
}

function renderIssues(summary, strings) {
  const container = document.getElementById('home_issues')
  if (!container) return

  const issues = []

  if (summary.monitor.state !== null && summary.monitor.state !== MONITOR_STATE.TRACING) {
    issues.push({
      tone: summary.monitor.state === MONITOR_STATE.EXITING ? '' : 'warn',
      title: strings.issues.monitor,
      body: summary.monitor.reason || monitorLabel(summary.monitor.state, strings).text
    })
  }

  summary.daemons.filter((daemon) => !daemon.running).forEach((daemon) => {
    issues.push({
      tone: '',
      title: fill(strings.issues.daemon, { bits: daemon.bits }),
      body: daemon.reason || strings.components.notRunning
    })
  })

  if (umountDisabled) {
    issues.push({
      tone: 'warn',
      title: strings.issues.umountOff,
      body: strings.issues.umountOffBody,
      action: 'actions'
    })
  }

  if (summary.magiskCacheFallback) {
    issues.push({
      tone: 'warn',
      title: strings.issues.cacheFallback,
      body: strings.issues.cacheFallbackBody
    })
  }

  if (summary.failedModules.length) {
    issues.push({
      tone: 'warn',
      title: strings.issues.failedLoad,
      bodyHTML: summary.failedModules.map((id) => `<bdi>${escapeHTML(id)}</bdi>`).join(document.documentElement.dir === 'rtl' ? '، ' : ', ')
    })
  }

  const broken = (zygiskModules || []).filter((mod) => mod.status === 'notLoaded' || mod.status === 'partial')
  if (broken.length) {
    issues.push({
      tone: 'warn',
      title: fill(strings.issues.modules, { count: broken.length }),
      /* INFO: An Arabic comma between the isolated names in RTL, so each comma stays after its name. */
      bodyHTML: broken.map((mod) => `<bdi>${escapeHTML(mod.name)}</bdi>`).join(document.documentElement.dir === 'rtl' ? '، ' : ', '),
      action: 'modules'
    })
  }

  container.innerHTML = issues.map((issue) => `
    <${issue.action ? 'button type="button"' : 'div'} class="kit-banner kit-rim ${issue.tone === 'warn' ? 'is-warn' : ''}" ${issue.action ? `data-action="${issue.action}"` : ''}>
      ${kitIcon(issue.tone === 'warn' ? 'alert' : 'circle-x', 20)}
      <span style="flex: 1; min-width: 0;"><b>${escapeHTML(issue.title)}</b>${issue.bodyHTML || escapeHTML(issue.body)}</span>
      ${issue.action ? kitIcon('chevron-right', 18, 'kit-chev') : ''}
    </${issue.action ? 'button' : 'div'}>
  `).join('')
}

function renderComponents(summary, strings) {
  const container = document.getElementById('home_components')
  if (!container) return

  const section = document.getElementById('home_components_section')
  if (!summary.known) {
    if (section) section.style.display = 'none'
    container.innerHTML = ''

    return
  }

  if (section) section.style.display = ''

  const monitor = monitorLabel(summary.monitor.state, strings)
  const tiles = [
    tile({ label: strings.components.monitor, value: monitor.text, tone: monitor.tone, iconName: 'activity', action: 'actions' })
  ]

  summary.daemons.forEach((daemon) => {
    tiles.push(tile({
      label: fill(strings.components.daemon, { bits: daemon.bits }),
      value: daemon.running ? strings.components.running : strings.components.notRunning,
      hint: daemon.running ? modulesText(daemon.modules.length, strings) : daemon.reason,
      tone: daemon.running ? 'ok' : 'err',
      iconName: 'cpu'
    }))
  })

  summary.zygotes.forEach((zygote) => {
    tiles.push(tile({
      label: `Zygote${zygote.bits}`,
      value: zygote.injected ? strings.info.zygote.injected : strings.info.zygote.notInjected,
      tone: zygote.injected ? 'ok' : 'err',
      iconName: 'shield'
    }))
  })

  /* INFO: Count every installed Zygisk module, not only the loaded ones. */
  const installed = zygiskModules ? zygiskModules.filter((mod) => mod.status !== 'disabled' && mod.status !== 'removal') : null
  const workingCount = installed ? installed.filter((mod) => mod.status === 'working').length : summary.modules.length
  const hasIssues = installed ? installed.some((mod) => mod.status === 'notLoaded' || mod.status === 'partial') : false

  tiles.push(tile({
    label: strings.components.modules,
    value: installed ? `${workingCount} / ${installed.length}` : zygiskPending ? '…' : String(summary.modules.length),
    hint: installed ? fill(strings.components.modulesWorking, { count: workingCount }) : strings.components.viewAll,
    tone: hasIssues ? 'warn' : (workingCount ? 'ok' : ''),
    iconName: 'puzzle',
    action: 'modules'
  }))

  container.innerHTML = tiles.join('')
}

function renderHiding(summary, strings) {
  const container = document.getElementById('home_hiding')
  if (!container) return

  if (installedModules === null) {
    container.innerHTML = tile({ label: '…', iconName: 'shield' })

    return
  }

  const loadedIds = summary.modules.map((mod) => mod.id)
  const found = detectHidingModules(installedModules, loadedIds)

  if (found.length === 0) {
    container.innerHTML = tile({ label: strings.hiding.none, hint: strings.hiding.noneHint, iconName: 'shield' })

    return
  }

  container.innerHTML = found.map((mod) => {
    let value = strings.hiding.enabled
    let tone = 'ok'
    let hint = strings.hiding.roles[mod.key]

    if (mod.removed || !mod.enabled) {
      /* INFO: Zygisk modules are loaded into Zygote at boot. Removing or disabling one
                 only takes effect after a restart, so until then it keeps running. */
      if (mod.loaded) {
        value = strings.hiding.activeUntilRestart
        tone = 'warn'
        hint = mod.removed ? strings.hiding.removedHint : strings.hiding.disabledHint
      } else {
        value = mod.removed ? strings.hiding.removed : strings.hiding.disabled
        tone = ''
      }
    } else if (mod.zygisk && summary.known) {
      /* INFO: A Zygisk based hider that NextZygisk did not load is not protecting anything. */
      value = mod.loaded ? strings.hiding.active : strings.hiding.notLoaded
      tone = mod.loaded ? 'ok' : 'warn'
    }

    /* INFO: A copy flashed after removing it waits in modules_update and is installed at
               the next boot, which undoes the removal. Say so instead of hiding it. */
    if (mod.update) hint = mod.removed ? strings.hiding.reinstallHint : strings.hiding.updateHint

    return tile({
      label: mod.name || mod.label,
      isolate: true,
      value,
      hint,
      tone,
      iconName: 'shield',
      action: 'modules'
    })
  }).join('')
}

function deviceRows(strings) {
  const d = lastDevice
  const androidValue = d.android ? `${d.android}${d.sdk ? ` · ${fill(strings.device.sdk, { sdk: d.sdk })}` : ''}` : null

  return [
    [ strings.device.model, [ d.brand, d.model ].filter(Boolean).join(' ') + (d.device ? ` (${d.device})` : '') ],
    [ strings.androidVersion, androidValue ],
    [ strings.device.patch, d.patch ],
    [ strings.device.build, d.build ],
    [ strings.linuxKernelVersion, d.kernel ],
    [ strings.device.selinux, d.selinux ],
    [ strings.device.abi, d.abi ? d.abi.replace(/,/g, ', ') : null ],
    [ strings.device.uptime, d.uptime ? formatDuration(d.uptime, strings) : null ],
    [ strings.info.root, getCachedRoot(strings) ],
    [ strings.info.version, lastVersion ],
    [ strings.device.pids, [ d.monitorpid && `monitor ${d.monitorpid}`, d.daemonpid && `zygiskd ${d.daemonpid}` ].filter(Boolean).join(' · ') ]
  ].filter(([ , value ]) => value && String(value).trim().length)
}

let cachedRoot = null
function getCachedRoot(strings) {
  if (cachedRoot === 'Multiple') return strings.rootImpls.multiple

  return cachedRoot
}

function renderDevice(strings) {
  const container = document.getElementById('home_device')
  if (!container) return

  if (!deviceLoaded) {
    container.innerHTML = [ strings.device.model, strings.androidVersion, strings.linuxKernelVersion ].map((label) => `
      <div class="kit-kv-row"><span class="kit-kv-k">${escapeHTML(label)}</span><span class="kit-kv-v">…</span></div>
    `).join('')

    return
  }

  const rows = deviceRows(strings)
  /* INFO: One aligned line per value; a tap copies the full value. */
  container.innerHTML = rows.map(([ label, value ]) => `
    <button type="button" class="kit-kv-row" data-copy="${escapeHTML(value)}" title="${escapeHTML(value)}">
      <span class="kit-kv-k">${escapeHTML(label)}</span>
      <span class="kit-kv-v" dir="ltr" translate="no">${escapeHTML(value)}</span>
    </button>
  `).join('') || `<div class="kit-kv-row"><span class="kit-kv-k">${escapeHTML(strings.unknown)}</span></div>`
}

function renderUpdated(strings) {
  const el = document.getElementById('home_updated')
  if (!el || !lastUpdate) return

  const updated = fill(strings.updated, { time: timeAgo(lastUpdate, strings) })
  el.textContent = ''
  if (lastVersion) {
    /* INFO: The version is isolated so it stays in place before the RTL text. */
    const version = document.createElement('bdi')
    version.textContent = lastVersion.split(' ')[0]
    el.append(version, ` · ${updated}`)
  } else {
    el.textContent = updated
  }
}

/* INFO: Draws every section from what has been read so far. Sections whose data is
           still loading show "…" placeholders. */
function renderAll(state, strings, modStrings, withDevice) {
  if (!strings || !isActive()) return

  const summary = summarizeState(state)
  cachedRoot = summary.root

  renderHero(summary, overallStatus(summary), strings)
  renderIssues(summary, strings)
  renderComponents(summary, strings)
  renderHiding(summary, strings)
  renderHeroStats(summary, strings)
  renderModulesOverview(modStrings)
  if (withDevice) renderDevice(strings)
}

/* INFO: Resolves as soon as the state and strings are on screen. With `full`, the slower
           reads (device info, installed and Zygisk module scans, umount flag) continue in
           the background and fill their sections when they arrive; `background` resolves
           when all of them are done. */
let background = Promise.resolve()

async function refresh({ full = false } = {}) {
  if (refreshing) return
  refreshing = true

  const button = document.getElementById('home_refresh')
  if (button) button.classList.add('kit-spin')

  let state = null
  let strings = null
  let modStrings = null
  const redraw = () => renderAll(state, strings, modStrings, full)

  try {
    /* INFO: Started right away, in parallel with the state read. */
    const slow = full ? [
      getDeviceInfo().then((info) => { lastDevice = info }).finally(() => { deviceLoaded = true }),
      getModuleProp().then((prop) => { lastVersion = prop.version || null }),
      getInstalledModules().then((mods) => { installedModules = mods }),
      isUmountDisabled().then((disabled) => { umountDisabled = disabled })
    ] : [ !lastVersion ? getModuleProp().then((prop) => { lastVersion = prop.version || null }) : null ]

    ;[ state, strings, modStrings ] = await Promise.all([ getState(), getStrings('home'), getStrings('modules') ])
    if (!strings || !isActive()) return

    redraw()
    lastUpdate = Date.now()
    renderUpdated(strings)

    const summary = summarizeState(state)
    /* INFO: A failed read still redraws (its section shows "unknown"), then reaches the global
               error handler through `background`, as before. */
    const scans = slow.filter(Boolean).map((promise) => promise.finally(redraw))
    if (full || zygiskModules === null) {
      zygiskPending = zygiskModules === null
      scans.push(getZygiskModules(summary).then((mods) => { zygiskModules = mods }).finally(() => { zygiskPending = false; redraw() }))
    }

    background = Promise.all(scans).then(() => { if (strings && isActive()) renderUpdated(strings) })
  } finally {
    refreshing = false

    background.catch(() => {}).then(() => {
      const btn = document.getElementById('home_refresh')
      if (btn) setTimeout(() => btn.classList.remove('kit-spin'), 300)
    })
  }
}

export async function loadOnce() {

}

export async function loadOnceView() {
  await refresh({ full: true })

  /* INFO: This hides the throbber screen */
  loading_screen.style.display = 'none'
  window.dispatchEvent(new Event('nz:home-shown'))
}

export async function onceViewAfterUpdate() {
  await refresh({ full: true })
}

export async function load() {
  const strings = await getStrings('home')

  const refreshButton = document.getElementById('home_refresh')
  refreshButton.innerHTML = kitIcon('refresh-ccw', 20)
  utils.addListener(refreshButton, 'click', () => {
    haptic()
    refresh({ full: true })
  })

  utils.addListener(document.getElementById('home_components'), 'click', (event) => {
    const target = event.target.closest('[data-action]')
    if (!target) return

    haptic()
    loadPage(target.getAttribute('data-action'))
  })

  utils.addListener(document.getElementById('home_issues'), 'click', (event) => {
    const target = event.target.closest('[data-action]')
    if (!target) return

    haptic()
    loadPage(target.getAttribute('data-action'))
  })

  utils.addListener(document.getElementById('home_hiding'), 'click', (event) => {
    if (!event.target.closest('[data-action]')) return

    haptic()
    loadPage('modules')
  })

  utils.addListener(document.getElementById('home_modules'), 'click', (event) => {
    if (!event.target.closest('[data-action]')) return

    haptic()
    loadPage('modules')
  })

  utils.addListener(document.getElementById('home_modules_all'), 'click', () => {
    haptic()
    loadPage('modules')
  })

  /* INFO: Quick tools, only visible on wide screens. */
  const actionStrings = await getStrings('actions')
  /* INFO: Hero buttons: ask the daemon for its info, and open the live logs. */
  utils.addListener(document.getElementById('home_query'), 'click', async () => {
    haptic()

    const output = await queryDaemonInfo()
    if (!actionStrings) return

    const copy = await kitDialog({
      title: strings.hero.query,
      message: output || actionStrings.daemon.notRunning,
      icon: 'cpu',
      mono: !!output,
      wide: true,
      actions: [
        ...(output ? [ { label: strings.copy, value: 'copy', kind: 'neutral' } ] : []),
        { label: strings.close, value: false, kind: 'filled', eyes: 'happy' }
      ]
    })

    if (copy === 'copy') copyText(output, strings.copied)
  })

  utils.addListener(document.getElementById('home_logs'), 'click', () => {
    if (actionStrings) runTool('logs', actionStrings)
  })

  if (actionStrings) {
    document.getElementById('home_tools_title').textContent = actionStrings.tools.title
    document.getElementById('home_tools').innerHTML = toolsHTML(actionStrings, [ 'logs', 'export', 'copyState', 'copyReport', 'restart' ])

    utils.addListener(document.getElementById('home_tools'), 'click', (event) => {
      const tool = event.target.closest('[data-tool]')?.getAttribute('data-tool')
      if (tool) runTool(tool, actionStrings)
    })
  }

  utils.addListener(document.getElementById('home_device'), 'click', (event) => {
    const value = event.target.closest('[data-copy]')?.getAttribute('data-copy')
    if (value) copyText(value, strings.copied)
  })

  utils.addListener(document.getElementById('home_copy_device'), 'click', () => {
    const report = deviceRows(strings).map(([ label, value ]) => `${label}: ${value}`).join('\n')
    copyText(report, strings.copied)
  })

  /* INFO: Re-render quickly when coming back to the page, then keep it live. */
  if (lastUpdate && Date.now() - lastUpdate > 1500) refresh()

  stopPolling()
  stopPolling = startPolling(() => refresh(), isActive)

  clearInterval(tickerTimer)
  tickerTimer = setInterval(() => {
    if (!isActive()) return clearInterval(tickerTimer)
    /* INFO: Nothing to redraw while the WebUI is in the background. */
    if (document.hidden) return

    renderUpdated(strings)
  }, 1000)
}
