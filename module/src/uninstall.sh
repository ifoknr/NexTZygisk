#!/system/bin/sh

set -e

export TMP_PATH=/data/adb/rezygisk
rm -rf "$TMP_PATH"

# INFO: Turn back on the Zygisk implementations the installer disabled (and only those).
for marker in /data/adb/nextzygisk/disabled_*; do
  [ -f "$marker" ] || continue

  other=${marker##*/disabled_}
  rm -f "/data/adb/modules/$other/disable"
done

# INFO: Persistent NextZygisk settings
rm -rf /data/adb/nextzygisk

rm -f /data/adb/service.d/rezygisk.sh

# INFO: Only removes if dir is empty
rmdir /data/adb/service.d 2>/dev/null || true

exit 0
