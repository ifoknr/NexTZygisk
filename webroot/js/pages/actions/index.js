import { whichCurrentPage } from '../navbar.js'
import { getStrings } from '../pageLoader.js'
import utils from '../utils.js'
import { toast } from '../../kernelsu.js'
import { kitIcon } from '../../../kit/kit.js'
import { queryDaemonInfo, runTool, toolsHTML } from '../../tools.js'
import {
  MONITOR_STATE,
  confirmDialog,
  getState,
  haptic,
  isUmountDisabled,
  monitorControl,
  setUmountDisabled,
  startPolling,
  summarizeState
} from '../../rz.js'

let busy = false
let stopPolling = () => {}

/* INFO: Mini pages (e.g. logs) overlay this page, keep it alive under them. */
function isActive() {
  return /^(actions$|mini_actions_)/.test(whichCurrentPage() || '')
}

/* INFO: Function replacement so a module name that contains `$` is not treated as a pattern. */
function fill(template, values) {
  return String(template || '').replace(/\{(\w+)\}/g, (_, key) => (values[key] !== undefined ? String(values[key]) : ''))
}

function renderMonitor(summary, strings) {
  const pill = document.getElementById('monitor_status')
  const text = document.getElementById('monitor_status_text')
  const reason = document.getElementById('monitor_reason')
  if (!pill || !text) return

  const map = {
    [MONITOR_STATE.TRACING]: [ strings.monitor.status.tracing, 'ok' ],
    [MONITOR_STATE.STOPPING]: [ strings.monitor.status.stopping, 'warn' ],
    [MONITOR_STATE.STOPPED]: [ strings.monitor.status.stopped, 'warn' ],
    [MONITOR_STATE.EXITING]: [ strings.monitor.status.exiting, 'err' ]
  }

  const [ label, tone ] = map[summary.monitor.state] || [ strings.monitor.status.unknown, 'muted' ]

  text.textContent = label
  pill.className = `kit-badge ${{ ok: '', warn: 'is-warn', err: 'is-err', muted: 'is-mute' }[tone]}`

  reason.textContent = summary.monitor.reason
    ? `${strings.monitor.reason}: ${summary.monitor.reason}`
    : strings.monitor.description

  const extra = document.getElementById('monitor_extra')
  if (extra) {
    const lines = []
    if (summary.slowRequests > 0) {
      lines.push(fill(strings.monitor.slowSome, {
        count: summary.slowRequests,
        name: summary.lastSlowProcess || ''
      }))
    } else {
      lines.push(strings.monitor.slowNone)
    }

    if (summary.failedModules.length) {
      lines.push(fill(strings.monitor.failedLoad, { names: summary.failedModules.join(', ') }))
    }

    if (summary.magiskCacheFallback) lines.push(strings.monitor.cacheFallback)

    extra.replaceChildren(...lines.map((line) => {
      const row = document.createElement('div')
      row.textContent = line

      return row
    }))
  }

  const state = summary.monitor.state
  const exited = state === MONITOR_STATE.EXITING || state === null

  document.getElementById('monitor_start_button').disabled = busy || exited || state === MONITOR_STATE.TRACING
  document.getElementById('monitor_pause_button').disabled = busy || exited || state !== MONITOR_STATE.TRACING
  document.getElementById('monitor_stop_button').disabled = busy || exited
}

async function refresh() {
  const [ state, strings ] = await Promise.all([ getState(), getStrings('actions') ])
  if (!strings || !isActive()) return null

  const summary = summarizeState(state)
  renderMonitor(summary, strings)

  return summary
}

/* INFO: Sends a control command and waits (up to ~3s) for state.json to reflect it,
           instead of optimistically faking the new state. */
async function sendMonitorCommand(command, expected) {
  const strings = await getStrings('actions')

  busy = true
  await refresh()

  const result = await monitorControl(command)
  if (!result.ok) {
    toast(strings.monitor.failed)
  } else {
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250))

      const summary = summarizeState(await getState())
      if (expected.includes(summary.monitor.state) || summary.monitor.state === null) break
    }
  }

  busy = false
  await refresh()
}

async function runDaemonInfo(strings) {
  const output = document.getElementById('daemon_output')
  output.textContent = '…'

  const text = await queryDaemonInfo()
  if (!isActive()) return

  output.textContent = text || strings.daemon.notRunning
}

async function renderUmount(strings) {
  const disabled = await isUmountDisabled()
  if (!isActive()) return

  const toggle = document.getElementById('umount_switch')
  const desc = document.getElementById('umount_desc')
  if (!toggle || !desc) return

  toggle.checked = !disabled
  desc.textContent = disabled ? strings.umount.off : strings.umount.on
  desc.style.color = disabled ? 'var(--k-warn)' : ''
  document.getElementById('umount_icon')?.classList.toggle('is-mute', disabled)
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
  const strings = await getStrings('actions')

  document.getElementById('monitor_icon').innerHTML = kitIcon('activity')
  document.getElementById('monitor_start_icon').innerHTML = kitIcon('play', 16)
  document.getElementById('monitor_pause_icon').innerHTML = kitIcon('pause', 16)
  document.getElementById('monitor_stop_icon').innerHTML = kitIcon('square', 16)

  document.getElementById('actions_tools').innerHTML = toolsHTML(strings)
  renderUmount(strings)

  utils.addListener(document.getElementById('umount_switch'), 'change', async (event) => {
    haptic()

    const toggle = event.target
    const enable = toggle.checked

    if (!enable) {
      /* INFO: Turning it off weakens hiding, make sure it is intended. */
      toggle.checked = true

      const ok = await confirmDialog({
        title: strings.umount.confirmTitle,
        message: strings.umount.confirmMessage,
        confirm: strings.umount.confirm,
        cancel: strings.cancel,
        danger: true
      })
      if (!ok) return

      toggle.checked = false
    }

    const result = await setUmountDisabled(!enable)
    if (!result.ok) {
      toast(strings.umount.failed)
      toggle.checked = !enable

      return
    }

    toast(strings.umount.reboot)
    renderUmount(strings)
  })

  utils.addListener(document.getElementById('monitor_start_button'), 'click', () => {
    haptic()
    sendMonitorCommand('start', [ MONITOR_STATE.TRACING ])
  })

  utils.addListener(document.getElementById('monitor_pause_button'), 'click', () => {
    haptic()
    sendMonitorCommand('stop', [ MONITOR_STATE.STOPPING, MONITOR_STATE.STOPPED ])
  })

  utils.addListener(document.getElementById('monitor_stop_button'), 'click', async () => {
    haptic()

    const ok = await confirmDialog({
      title: strings.monitor.confirmExit.title,
      message: strings.monitor.confirmExit.message,
      confirm: strings.monitor.button.stop,
      cancel: strings.cancel,
      danger: true
    })
    if (!ok) return

    sendMonitorCommand('exit', [ MONITOR_STATE.EXITING ])
  })

  utils.addListener(document.getElementById('daemon_run'), 'click', () => {
    haptic()
    runDaemonInfo(strings)
  })

  utils.addListener(document.getElementById('actions_tools'), 'click', (event) => {
    const tool = event.target.closest('[data-tool]')?.getAttribute('data-tool')
    if (tool) runTool(tool, strings)
  })

  await refresh()

  stopPolling()
  stopPolling = startPolling(() => (busy ? null : refresh()), isActive)
}
