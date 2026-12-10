import { whichCurrentPage } from '../navbar.js'
import { getStrings } from '../pageLoader.js'
import utils from '../utils.js'
import { kitIcon } from '../../../kit/kit.js'
import { copyText, escapeHTML, getState, getZygiskModules, haptic, startPolling, summarizeState } from '../../rz.js'

const STATUS_TONE = {
  working: 'ok',
  partial: 'warn',
  notLoaded: 'err',
  disabled: 'muted',
  removal: 'err',
  pending: 'warn',
  unknown: 'muted'
}

const ISSUES = [ 'partial', 'notLoaded', 'unknown' ]

let modules = []
let query = ''
let filter = 'all'
let loading = false
let lastSignature = ''
let stopPolling = () => {}
const openCards = new Set()

function isActive() {
  return whichCurrentPage() === 'modules'
}

function hueOf(text) {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0

  return Math.abs(hash) % 360
}

function reasonText(mod, strings) {
  if (!mod.reason) return null

  return (strings.reasons[mod.reason.key] || '')
    .replace('{abi}', mod.reason.abi || '')
    .replace('{bits}', mod.reason.bits || '')
}

/* INFO: ABI names and paths (arm64-v8a, zygisk/x86.so) never break across lines and keep
           their left to right order inside Arabic text. */
function keepTokens(text) {
  const nobr = (part) => part.replace(/[A-Za-z0-9_./]+(?:[-,][A-Za-z0-9_./]+)+/g, (token) => `<span class="kit-nobr">${token}</span>`)

  /* INFO: A Latin list such as "arm64-v8a, armeabi-v7a" keeps its left-to-right order inside RTL text. */
  return escapeHTML(text).replace(/[A-Za-z0-9_./]+(?:-[A-Za-z0-9_./]+)*(?:, ?[A-Za-z0-9_./]+(?:-[A-Za-z0-9_./]+)*)*/g, (run) => /[-,]/.test(run) ? `<span dir="ltr">${nobr(run)}</span>` : run)
}

const TONE_CLASS = { ok: '', warn: 'is-warn', err: 'is-err', muted: 'is-mute' }

/* INFO: One expandable row per module: name, id and status; a tap shows the details. */
function moduleCard(mod, strings) {
  const tone = STATUS_TONE[mod.status] || 'muted'
  const reason = reasonText(mod, strings)
  const faded = mod.status === 'disabled' || mod.status === 'removal'
  const open = openCards.has(mod.id)

  const tags = []
  mod.targets.forEach((target) => {
    if (!target.hasLib) return

    tags.push(`<span dir="ltr" class="kit-tag ${target.loaded ? '' : 'is-mute'}">${escapeHTML(target.bits)}-bit${target.loaded ? ' ✓' : ''}</span>`)
  })
  if (mod.updatePending) tags.push(`<span class="kit-tag is-err">${escapeHTML(strings.updatePending)}</span>`)
  if (mod.webui) tags.push('<span class="kit-tag is-mute">WebUI</span>')
  if (mod.action) tags.push('<span class="kit-tag is-mute">Action</span>')

  /* INFO: Module-supplied text is isolated with <bdi> so its punctuation stays in place in RTL. */
  const meta = [
    mod.version && `<bdi dir="ltr">${escapeHTML(mod.version)}</bdi>`,
    mod.author && `${escapeHTML(strings.by)} <bdi>${escapeHTML(mod.author)}</bdi>`
  ].filter(Boolean).join(' · ')

  const kv = (label, value, mono = false) => `
    <div class="kit-kv-row">
      <span class="kit-kv-k ${mono ? 'kit-mono' : ''}" ${mono ? 'dir="ltr"' : ''}>${escapeHTML(label)}</span>
      <span class="kit-kv-v" dir="ltr">${escapeHTML(value)}</span>
    </div>
  `

  const libRows = mod.targets.map((target) => kv(`zygisk/${target.abi}.so`, !target.hasLib ? strings.lib.missing : target.loaded ? strings.lib.loaded : strings.lib.notLoaded, true)).join('')

  return `
    <div class="kit-mod" data-module="${escapeHTML(mod.id)}" data-open="${open}">
      <div class="kit-row" role="button" tabindex="0" aria-expanded="${open}">
        <span class="kit-ibox ${faded ? 'is-mute' : TONE_CLASS[tone]}">${kitIcon('puzzle')}</span>
        <span class="kit-row-body">
          <span class="kit-row-title"><bdi>${escapeHTML(mod.name)}</bdi></span>
          <span class="kit-row-desc">${meta ? meta : `<bdi class="kit-mono">${escapeHTML(mod.id)}</bdi>`}</span>
          ${reason ? `<span class="kit-mod-reason" style="color: var(--k-${tone === 'err' ? 'e' : 'warn'});">${keepTokens(reason)}</span>` : ''}
        </span>
        <span class="kit-badge ${TONE_CLASS[tone]}">${escapeHTML(strings.status[mod.status])}</span>
        ${kitIcon('chevron-down', 18, 'kit-mod-caret')}
      </div>
      <div class="kit-mod-extra">
        ${mod.description ? `<div class="kit-mod-desc"><bdi>${escapeHTML(mod.description)}</bdi></div>` : ''}
        ${tags.length ? `<div class="kit-mod-tags">${tags.join('')}</div>` : ''}
        <div class="kit-kv">
          ${kv('ID', mod.id, false)}
          ${libRows}
          ${mod.versionCode ? kv(strings.versionCode, mod.versionCode) : ''}
          ${kv(strings.path, `/data/adb/modules/${mod.id}`)}
        </div>
        <button type="button" class="kit-btn kit-btn--tonal" data-copy-id="${escapeHTML(mod.id)}">${kitIcon('copy')}<span>${escapeHTML(strings.copyId)}</span></button>
      </div>
    </div>
  `
}

function render(strings) {
  const list = document.getElementById('modules_list')
  if (!list) return

  const working = modules.filter((mod) => mod.status === 'working').length
  const issues = modules.filter((mod) => ISSUES.includes(mod.status)).length

  document.getElementById('modules_count').textContent = modules.length
    ? [ strings.count.replace('{count}', modules.length), strings.countWorking.replace('{count}', working), issues ? strings.countIssues.replace('{count}', issues) : null ].filter(Boolean).join(' · ')
    : ' '

  document.getElementById('modules_search_box').style.display = modules.length > 3 ? '' : 'none'
  document.getElementById('modules_filter').style.display = modules.length > 1 ? '' : 'none'
  document.querySelectorAll('#modules_filter [data-filter]').forEach((button) => {
    button.setAttribute('aria-pressed', button.getAttribute('data-filter') === filter ? 'true' : 'false')
  })

  if (modules.length === 0) {
    list.innerHTML = `
      <div class="kit-empty">
        ${kitIcon('puzzle', 28)}
        <b>${escapeHTML(strings.notAvaliable)}</b>
        <span>${escapeHTML(strings.emptyHint)}</span>
      </div>
    `

    return
  }

  const q = query.trim().toLowerCase()
  const filtered = modules
    .filter((mod) => filter === 'all' || (filter === 'working' ? mod.status === 'working' : ISSUES.includes(mod.status)))
    .filter((mod) => !q || [ mod.name, mod.id, mod.author, mod.description ].some((field) => field && field.toLowerCase().includes(q)))

  if (filtered.length === 0) {
    list.innerHTML = `<div class="kit-empty">${kitIcon('search', 28)}<b>${escapeHTML(strings.noResults)}</b></div>`

    return
  }

  list.innerHTML = filtered.map((mod) => moduleCard(mod, strings)).join('')
}

async function refresh() {
  if (loading) return
  loading = true

  const button = document.getElementById('modules_refresh')
  if (button) button.classList.add('kit-spin')

  try {
    const [ state, strings ] = await Promise.all([ getState(), getStrings('modules') ])
    if (!strings) return

    const next = await getZygiskModules(summarizeState(state))
    const signature = JSON.stringify(next)

    /* INFO: Polling must not replay the card animations when nothing changed. */
    if (signature === lastSignature && document.getElementById('modules_list')?.childElementCount) return

    lastSignature = signature
    modules = next

    if (isActive()) render(strings)
  } finally {
    loading = false

    const btn = document.getElementById('modules_refresh')
    if (btn) setTimeout(() => btn.classList.remove('kit-spin'), 300)
  }
}

export async function loadOnce() {

}

export async function loadOnceView() {
  await refresh()
}

export async function onceViewAfterUpdate() {
  await refresh()
}

export async function load() {
  const strings = await getStrings('modules')

  const refreshButton = document.getElementById('modules_refresh')
  refreshButton.innerHTML = kitIcon('refresh-ccw', 20)
  document.getElementById('modules_search_icon').innerHTML = kitIcon('search')

  utils.addListener(refreshButton, 'click', () => {
    haptic()
    refresh()
  })

  const search = document.getElementById('modules_search')
  search.value = query
  utils.addListener(search, 'input', () => {
    query = search.value
    render(strings)
  })

  utils.addListener(document.getElementById('modules_filter'), 'click', (event) => {
    const value = event.target.closest('[data-filter]')?.getAttribute('data-filter')
    if (!value) return

    haptic()
    filter = value
    render(strings)
  })

  utils.addListener(document.getElementById('modules_list'), 'click', (event) => {
    const copyId = event.target.closest('[data-copy-id]')?.getAttribute('data-copy-id')
    if (copyId) {
      event.stopPropagation()
      copyText(copyId, strings.copied)

      return
    }

    /* INFO: Only the row toggles; taps inside the details (to select or copy) do not. */
    const row = event.target.closest('[data-module] > .kit-row')
    if (!row) return
    const card = row.parentElement

    haptic()

    const id = card.getAttribute('data-module')
    const open = card.getAttribute('data-open') !== 'true'
    card.setAttribute('data-open', open ? 'true' : 'false')
    row.setAttribute('aria-expanded', open ? 'true' : 'false')

    if (open) openCards.add(id)
    else openCards.delete(id)
  })

  /* INFO: The card holds a button of its own, so it cannot be a <button>; Enter and
             Space open it like a tap. */
  utils.addListener(document.getElementById('modules_list'), 'keydown', (event) => {
    if ((event.key !== 'Enter' && event.key !== ' ') || !event.target.matches('[data-module] > .kit-row')) return

    event.preventDefault()
    event.target.click()
  })

  if (modules.length || query) render(strings)

  /* INFO: Live status, re-rendering keeps expanded cards open. */
  stopPolling()
  stopPolling = startPolling(() => refresh(), isActive)
}
