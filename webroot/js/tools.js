/* INFO: Tools shared by the Actions page and the Home quick tools (wide screens). */

import { loadPage } from './pages/pageLoader.js'
import { whichCurrentPage } from './pages/navbar.js'
import { toast } from './kernelsu.js'
import { kitIcon } from '../kit/kit.js'
import {
  LOG_TAGS,
  MODDIR,
  STATE_DIR,
  STATE_FILE,
  confirmDialog,
  copyText,
  escapeHTML,
  getPtracer,
  getState,
  haptic,
  run,
  summarizeState,
  buildDiagnosticReport
} from './rz.js'

const TOOLS = [
  { id: 'logs', iconName: 'terminal' },
  { id: 'export', iconName: 'download' },
  { id: 'copyState', iconName: 'copy' },
  { id: 'copyReport', iconName: 'copy' },
  { id: 'restart', iconName: 'rotate-ccw', danger: true },
  { id: 'reboot', iconName: 'power', danger: true }
]

/* INFO: File names and paths inside translated text keep their left-to-right order in RTL. */
function isolateLatin(text) {
  return escapeHTML(text).replace(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_-]+\.[A-Za-z0-9]+/g, (run) => `<bdi dir="ltr">${run}</bdi>`)
}

/* INFO: `strings` are the Actions page strings. Rows for a .kit-list. */
export function toolsHTML(strings, only = null) {
  return TOOLS
    .filter((tool) => !only || only.includes(tool.id))
    .map((tool) => `
      <button type="button" class="kit-row" data-tool="${tool.id}">
        <span class="kit-ibox ${tool.danger ? 'is-err' : ''}">${kitIcon(tool.iconName)}</span>
        <span class="kit-row-body">
          <span class="kit-row-title">${escapeHTML(strings.tools[tool.id].title)}</span>
          <span class="kit-row-desc">${isolateLatin(strings.tools[tool.id].desc)}</span>
        </span>
        ${kitIcon('chevron-right', 18, 'kit-chev')}
      </button>
    `).join('')
}

/* INFO: Asks every zygisk-ptrace binary for daemon info (PID, root, loaded modules). */
export async function queryDaemonInfo() {
  const ptracer = await getPtracer()
  const binaries = [ ptracer ]
  if (ptracer.endsWith('64')) binaries.push(ptracer.replace(/64$/, '32'))

  const command = binaries.map((bin) =>
    `if [ -x "${bin}" ]; then echo "# ${bin.split('/').pop()}"; "${bin}" info 2>&1 | tail -n +3; echo; fi`
  ).join(' ; ')

  const result = await run(command)

  return result.stdout.trim()
}

export async function exportDiagnostics(strings) {
  const ptracer = await getPtracer()
  const script = [
    'D=/sdcard/Download/NextZygisk',
    'mkdir -p "$D"',
    'F="$D/nextzygisk-diagnostics-$(date +%Y%m%d-%H%M%S).txt"',
    '{',
    'echo "===== NextZygisk diagnostics ====="; date; echo',
    `echo "===== module.prop ====="; cat ${MODDIR}/module.prop; echo`,
    `echo "===== state.json ====="; cat ${STATE_FILE}; echo`,
    'echo "===== device ====="; uname -a; echo "SELinux: $(getenforce)"',
    "getprop | grep -E 'ro\\.build\\.(version|fingerprint|type|tags)|ro\\.product\\.(model|brand|device|cpu)|ro\\.zygote|security_patch'",
    'echo; echo "===== processes ====="; ps -A -o PID,PPID,USER,NAME 2>/dev/null | grep -E "zygisk|zygote|PID"',
    'echo; echo "===== modules ====="; ls -la /data/adb/modules',
    `echo; echo "===== daemon info ====="; "${ptracer}" info 2>&1`,
    `echo; echo "===== webui errors ====="; cat ${STATE_DIR}/webui_error.log 2>/dev/null`,
    `echo; echo "===== logcat ====="; logcat -d -v threadtime -s ${LOG_TAGS.join(' ')} 2>&1 | tail -n 4000`,
    '} > "$F" 2>&1',
    'echo "$F"'
  ].join('\n')

  toast(strings.tools.export.working)

  const result = await run(script)
  const path = result.stdout.trim().split('\n').pop()

  if (result.ok && path) toast(strings.tools.export.done.replace('{path}', path))
  else toast(strings.tools.export.failed)
}

export async function runTool(tool, strings) {
  haptic()

  switch (tool) {
    case 'logs': {
      /* INFO: Mini pages belong to their parent page, so open it first (when used from Home). */
      if (whichCurrentPage() !== 'actions') await loadPage('actions')

      loadPage('mini_actions_logs')

      break
    }
    case 'export': {
      await exportDiagnostics(strings)

      break
    }
    case 'copyState': {
      const result = await run(`/system/bin/cat ${STATE_FILE}`)
      if (!result.ok) return toast(strings.tools.copyState.failed)

      await copyText(result.stdout, strings.copied)

      break
    }
    case 'copyReport': {
      const summary = summarizeState(await getState())
      await copyText(buildDiagnosticReport(summary), strings.copied)

      break
    }
    case 'restart': {
      const ok = await confirmDialog({
        title: strings.tools.restart.confirmTitle,
        message: strings.tools.restart.confirmMessage,
        confirm: strings.tools.restart.confirm,
        cancel: strings.cancel,
        danger: true
      })
      if (!ok) return

      await run('setprop ctl.restart zygote')

      break
    }
    case 'reboot': {
      const ok = await confirmDialog({
        title: strings.tools.reboot.confirmTitle,
        message: strings.tools.reboot.confirmMessage,
        confirm: strings.tools.reboot.confirm,
        cancel: strings.cancel,
        danger: true
      })
      if (!ok) return

      await run('svc power reboot || reboot')

      break
    }
  }
}
