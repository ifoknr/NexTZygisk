#!/bin/sh
# INFO: Host test for the post-fs-data watchdog. A hung script must be killed
#         and the next module script must still run. No Android tree required.

set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
# shellcheck source=../module/src/script_watchdog.sh
. "$ROOT/module/src/script_watchdog.sh"

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

cat > "$dir/hang.sh" << 'EOF'
#!/bin/sh
sleep 30
echo finished > "$1"
EOF
chmod +x "$dir/hang.sh"

cat > "$dir/ok.sh" << 'EOF'
#!/bin/sh
echo ok > "$1"
EOF
chmod +x "$dir/ok.sh"

cat > "$dir/fail.sh" << 'EOF'
#!/bin/sh
echo no >&2
exit 3
EOF
chmod +x "$dir/fail.sh"

start=$(date +%s)

# INFO: Same shape as post-fs-data.sh: set -e stays on around the loop, and a
#         failing or hung module must not abort the rest.
set -e
for step in hang fail ok; do
  set +e
  run_bounded 2 "$dir/$step" sh "$dir/$step.sh" "$dir/$step.out" || true
  set -e
done

end=$(date +%s)
elapsed=$((end - start))

if [ -f "$dir/hang.out" ]; then
  echo "hung script was not killed" >&2
  exit 1
fi

if [ ! -f "$dir/ok.out" ]; then
  echo "script after the hung one did not run" >&2
  exit 1
fi

if [ "$elapsed" -ge 15 ]; then
  echo "watchdog waited ${elapsed}s, expected about 2s" >&2
  exit 1
fi

echo "watchdog checks ok (${elapsed}s)"
