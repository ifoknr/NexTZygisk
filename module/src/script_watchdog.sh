# INFO: Bounded wait for another module's post-fs-data.sh. Sourced by
#         module/src/post-fs-data.sh and by the host test. POSIX sh only:
#         Android images often have no timeout(1).

watchdog_log() {
  if command -v log >/dev/null 2>&1; then
    log -p w -t "zygisk-sh" "$1"
  else
    printf '%s\n' "$1" >&2
  fi
}

# run_bounded SECONDS NAME COMMAND [ARGS...]
# Returns the command status, or 124 if it was still running after SECONDS
# and had to be killed. A caller with set -e must ignore this status when one
# module failing should not abort NextZygisk startup.
run_bounded() {
  _seconds="$1"
  _name="$2"
  shift 2

  "$@" &
  _pid=$!

  _i=0
  while [ "$_i" -lt "$_seconds" ]; do
    if ! kill -0 "$_pid" 2>/dev/null; then
      _rc=0
      wait "$_pid" || _rc=$?
      return "$_rc"
    fi

    sleep 1
    _i=$((_i + 1))
  done

  if kill -0 "$_pid" 2>/dev/null; then
    watchdog_log "post-fs-data.sh for ${_name} exceeded ${_seconds}s and was killed"
    kill "$_pid" 2>/dev/null || true
    sleep 1
    kill -9 "$_pid" 2>/dev/null || true
    wait "$_pid" 2>/dev/null || true

    return 124
  fi

  _rc=0
  wait "$_pid" || _rc=$?
  return "$_rc"
}
