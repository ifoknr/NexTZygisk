#include <ctype.h>
#include <stdlib.h>
#include <string.h>

#include <errno.h>
#include <limits.h>
#include <unistd.h>

#include "magisk.h"

#include "../utils.h"
#include "common.h"
#include "denylist_match.h"

#define SBIN_MAGISK LP_SELECT("/sbin/magisk32", "/sbin/magisk64")
#define BITLESS_SBIN_MAGISK "/sbin/magisk"
#define DEBUG_RAMDISK_MAGISK LP_SELECT("/debug_ramdisk/magisk32", "/debug_ramdisk/magisk64")
#define BITLESS_DEBUG_RAMDISK_MAGISK "/debug_ramdisk/magisk"

/* INFO: Longest path */
static char path_to_magisk[sizeof(DEBUG_RAMDISK_MAGISK)] = { 0 };

void magisk_get_existence(struct root_impl_state *state) {
  const char *magisk_files[] = {
    SBIN_MAGISK,
    BITLESS_SBIN_MAGISK,
    DEBUG_RAMDISK_MAGISK,
    BITLESS_DEBUG_RAMDISK_MAGISK
  };

  for (size_t i = 0; i < sizeof(magisk_files) / sizeof(magisk_files[0]); i++) {
    if (access(magisk_files[i], F_OK) != 0) continue;

    strcpy(path_to_magisk, magisk_files[i]);

    break;
  }

  if (path_to_magisk[0] == '\0') {
    state->state = Inexistent;

    return;
  }

  const char *argv[] = { "magisk", "-V", NULL };

  char magisk_version[32];
  if (!exec_command(magisk_version, sizeof(magisk_version), (const char *)path_to_magisk, argv)) {
    LOGE("Failed to execute magisk binary: %s", strerror(errno));

    state->state = Abnormal;

    return;
  }

  if (atoi(magisk_version) >= MIN_MAGISK_VERSION) state->state = Supported;
  else state->state = TooOld;
}

/* INFO: Every app launch asks for its process flags. Answering them used to spawn
           `magisk --sqlite` up to three times per launch. Instead, the relevant
           tables are loaded once and kept in memory until magisk.db changes. */
#define MAGISK_DB "/data/adb/magisk.db"
#define MAGISK_DB_WAL MAGISK_DB "-wal"
#define MAGISK_DB_JOURNAL MAGISK_DB "-journal"
#define MAGISK_SQLITE_MAX_OUTPUT (4 * 1024 * 1024)

static struct {
  bool valid;
  struct file_stamp db;
  struct file_stamp wal;
  struct file_stamp journal;
  char manager_pkg[NAME_MAX + 1];
  uid_t *root_uids;
  size_t root_uids_len;
  /* INFO: denylist "process" column values, matched with SQLite LIKE semantics */
  char **denylist;
  size_t denylist_len;
} magisk_cache = { 0 };

/* INFO: Literal denylist entries (no '%' or '_') are a prefix trie. Entries that
           contain those characters stay on a side list and use sqlite_like, so the
           match result does not change. */
struct denylist_node {
  struct denylist_node *sibling;
  struct denylist_node *child;
  unsigned char ch;
  bool terminal;
};

static struct denylist_node *denylist_trie = NULL;
static char **denylist_patterns = NULL;
static size_t denylist_patterns_len = 0;
static bool denylist_empty_literal = false;
static bool denylist_indexed = false;
static bool sqlite_fallback = false;
static struct dir_watch magisk_watch = { .fd = -1 };

static void denylist_trie_free(struct denylist_node *node) {
  while (node) {
    struct denylist_node *next = node->sibling;
    denylist_trie_free(node->child);
    free(node);
    node = next;
  }
}

static void magisk_denylist_index_clear(void) {
  denylist_trie_free(denylist_trie);
  denylist_trie = NULL;
  free(denylist_patterns);
  denylist_patterns = NULL;
  denylist_patterns_len = 0;
  denylist_empty_literal = false;
  denylist_indexed = false;
}

static void magisk_cache_free(void) {
  magisk_denylist_index_clear();

  free(magisk_cache.root_uids);

  for (size_t i = 0; i < magisk_cache.denylist_len; i++) {
    free(magisk_cache.denylist[i]);
  }
  free(magisk_cache.denylist);

  memset(&magisk_cache, 0, sizeof(magisk_cache));
}

bool magisk_sqlite_fallback(void) {
  return sqlite_fallback;
}

static char *magisk_sqlite(const char *query) {
  const char *const argv[] = { "magisk", "--sqlite", query, NULL };

  return exec_command_output((const char *)path_to_magisk, argv, MAGISK_SQLITE_MAX_OUTPUT);
}

/* INFO: Calls cb with the value of each "<column>=<value>" output line. */
static bool magisk_for_each_value(char *output, const char *column, bool (*cb)(const char *value)) {
  size_t column_len = strlen(column);

  char *save_ptr = NULL;
  for (char *line = strtok_r(output, "\n", &save_ptr); line; line = strtok_r(NULL, "\n", &save_ptr)) {
    if (strncmp(line, column, column_len) != 0 || line[column_len] != '=') continue;

    if (!cb(line + column_len + 1)) return false;
  }

  return true;
}

static bool magisk_cache_add_root_uid(const char *value) {
  uid_t *tmp = realloc(magisk_cache.root_uids, (magisk_cache.root_uids_len + 1) * sizeof(uid_t));
  if (!tmp) return false;

  magisk_cache.root_uids = tmp;
  magisk_cache.root_uids[magisk_cache.root_uids_len++] = (uid_t)strtoul(value, NULL, 10);

  return true;
}

static bool magisk_cache_add_denylist(const char *value) {
  char **tmp = realloc(magisk_cache.denylist, (magisk_cache.denylist_len + 1) * sizeof(char *));
  if (!tmp) return false;

  magisk_cache.denylist = tmp;

  char *entry = strdup(value);
  if (!entry) return false;

  magisk_cache.denylist[magisk_cache.denylist_len++] = entry;

  return true;
}

/* INFO: One GetProcessFlags request asks up to 3 questions. The database files are
           checked once per request (magisk_new_request), not 3 times. */
static bool magisk_cache_checked = false;

void magisk_new_request(void) {
  magisk_cache_checked = false;
}

static int cmp_root_uid(const void *a, const void *b) {
  uid_t ua = *(const uid_t *)a;
  uid_t ub = *(const uid_t *)b;
  if (ua < ub) return -1;
  if (ua > ub) return 1;

  return 0;
}

static bool denylist_trie_insert(const char *entry) {
  if (entry[0] == '\0') {
    denylist_empty_literal = true;

    return true;
  }

  struct denylist_node **link = &denylist_trie;
  for (const unsigned char *p = (const unsigned char *)entry; *p; p++) {
    unsigned char ch = (unsigned char)tolower(*p);
    struct denylist_node *node = *link;
    while (node && node->ch != ch) node = node->sibling;

    if (!node) {
      node = calloc(1, sizeof(*node));
      if (!node) return false;

      node->ch = ch;
      node->sibling = *link;
      *link = node;
    }

    if (p[1] == '\0') node->terminal = true;

    link = &node->child;
  }

  return true;
}

static bool denylist_trie_match(const char *process) {
  const struct denylist_node *node = denylist_trie;

  for (const unsigned char *p = (const unsigned char *)process; *p; p++) {
    unsigned char ch = (unsigned char)tolower(*p);
    while (node && node->ch != ch) node = node->sibling;
    if (!node) return false;
    if (node->terminal) return true;

    node = node->child;
  }

  return false;
}

static bool denylist_add_pattern(const char *entry) {
  char **tmp = realloc(denylist_patterns, (denylist_patterns_len + 1) * sizeof(char *));
  if (!tmp) return false;

  denylist_patterns = tmp;
  denylist_patterns[denylist_patterns_len++] = (char *)entry;

  return true;
}

/* INFO: Index after the rows are loaded. A failure here keeps the linear scan,
           which has the same answers. */
static void magisk_denylist_build_index(void) {
  magisk_denylist_index_clear();

  for (size_t i = 0; i < magisk_cache.denylist_len; i++) {
    const char *entry = magisk_cache.denylist[i];
    if (strpbrk(entry, "%_") != NULL) {
      if (!denylist_add_pattern(entry)) goto fail;
    } else if (!denylist_trie_insert(entry)) {
      goto fail;
    }
  }

  denylist_indexed = true;

  return;

  fail:
    magisk_denylist_index_clear();
}

static bool magisk_denylist_hit(const char *process) {
  if (!denylist_indexed) {
    for (size_t i = 0; i < magisk_cache.denylist_len; i++) {
      if (denylist_entry_matches(magisk_cache.denylist[i], process)) return true;
    }

    return false;
  }

  if (denylist_empty_literal) return true;
  if (denylist_trie_match(process)) return true;

  for (size_t i = 0; i < denylist_patterns_len; i++) {
    if (denylist_entry_matches(denylist_patterns[i], process)) return true;
  }

  return false;
}

/* INFO: Reads the three tables. Does not stat. Caller decides whether the watch
           or the stamps said a read is needed. */
static bool magisk_cache_fill(void) {
  char *output = magisk_sqlite("select value from strings where key=\"requester\" limit 1");
  if (!output) return false;

  snprintf(magisk_cache.manager_pkg, sizeof(magisk_cache.manager_pkg), "%s", "com.topjohnwu.magisk");
  if (strncmp(output, "value=", strlen("value=")) == 0) {
    char *end = strchr(output, '\n');
    if (end) *end = '\0';

    snprintf(magisk_cache.manager_pkg, sizeof(magisk_cache.manager_pkg), "%s", output + strlen("value="));
  }
  free(output);

  output = magisk_sqlite("select uid from policies where policy=2");
  if (!output) goto fail;

  bool ok = magisk_for_each_value(output, "uid", magisk_cache_add_root_uid);
  free(output);
  if (!ok) goto fail;

  output = magisk_sqlite("select process from denylist");
  if (!output) goto fail;

  ok = magisk_for_each_value(output, "process", magisk_cache_add_denylist);
  free(output);
  if (!ok) goto fail;

  if (magisk_cache.root_uids_len > 1)
    qsort(magisk_cache.root_uids, magisk_cache.root_uids_len, sizeof(uid_t), cmp_root_uid);

  magisk_denylist_build_index();
  magisk_cache.valid = true;

  LOGI("Magisk cache loaded: %zu root uids, %zu denylist entries", magisk_cache.root_uids_len, magisk_cache.denylist_len);

  return true;

  fail:
    LOGE("Failed to load Magisk database cache, falling back to direct queries");

    magisk_cache_free();

    return false;
}

/* INFO: Stamp path, used only when inotify could not be set up. Stamps are taken
           BEFORE the read, so a write racing with us only causes one extra reload. */
static bool magisk_cache_reload(void) {
  struct file_stamp db, wal, journal;
  file_stamp_get(MAGISK_DB, &db);
  file_stamp_get(MAGISK_DB_WAL, &wal);
  file_stamp_get(MAGISK_DB_JOURNAL, &journal);

  if (!db.exists) {
    if (magisk_cache.valid) magisk_cache_free();

    return false;
  }

  if (magisk_cache.valid && file_stamp_equal(&db, &magisk_cache.db) &&
      file_stamp_equal(&wal, &magisk_cache.wal) && file_stamp_equal(&journal, &magisk_cache.journal))
    return true;

  magisk_cache_free();

  if (!magisk_cache_fill()) return false;

  magisk_cache.db = db;
  magisk_cache.wal = wal;
  magisk_cache.journal = journal;

  return true;
}

static void magisk_watch_init(void) {
  if (magisk_watch.ready || magisk_watch.failed) return;

  const char *names[] = { "magisk.db", "magisk.db-wal", "magisk.db-journal" };
  dir_watch_open(&magisk_watch, "/data/adb", names, 3);
}

/* INFO: Returns true when the cache can be used. On any failure the callers fall
           back to querying magisk directly, exactly like before. A healthy inotify
           watch does not stat. sqlite_fallback stays set until a later reload works. */
static bool magisk_cache_refresh(void) {
  if (!magisk_cache_checked) {
    magisk_cache_checked = true;

    bool ok = false;
    magisk_watch_init();
    if (magisk_watch.ready && !magisk_watch.failed) {
      bool changed = dir_watch_changed(&magisk_watch);
      if (magisk_watch.failed) {
        ok = magisk_cache_reload();
      } else if (magisk_cache.valid && !changed) {
        ok = true;
      } else {
        /* INFO: Events were drained before the read. A write during the read is
                   pending for the next request, same as a stamp taken first. */
        magisk_cache_free();
        ok = magisk_cache_fill();
      }
    } else {
      ok = magisk_cache_reload();
    }

    sqlite_fallback = !ok;
  }

  return magisk_cache.valid;
}

bool magisk_uid_granted_root(uid_t uid) {
  if (magisk_cache_refresh()) {
    if (magisk_cache.root_uids_len == 0) return false;

    return bsearch(&uid, magisk_cache.root_uids, magisk_cache.root_uids_len, sizeof(uid_t), cmp_root_uid) != NULL;
  }

  char sqlite_cmd[256];
  snprintf(sqlite_cmd, sizeof(sqlite_cmd), "select 1 from policies where uid=%u and policy=2 limit 1", uid);

  const char *const argv[] = { "magisk", "--sqlite", sqlite_cmd, NULL };

  char result[32];
  if (!exec_command(result, sizeof(result), (const char *)path_to_magisk, argv)) {
    LOGE("Failed to execute magisk binary: %s", strerror(errno));

    return false;
  }

  return result[0] != '\0';
}

bool magisk_uid_should_umount(const char *const process) {
  if (magisk_cache_refresh()) return magisk_denylist_hit(process);

  /* INFO: Escape double quotes, so a crafted process name can never break out of
             the SQL string literal. */
  char escaped[PROCESS_NAME_MAX_LEN * 2];
  size_t j = 0;
  for (size_t i = 0; process[i] != '\0' && j + 2 < sizeof(escaped); i++) {
    if (process[i] == '"') escaped[j++] = '"';
    escaped[j++] = process[i];
  }
  escaped[j] = '\0';

  char sqlite_cmd[64 + sizeof(escaped)];
  /* INFO: Find if process string starts with any data in "process" column */
  snprintf(sqlite_cmd, sizeof(sqlite_cmd), "SELECT 1 FROM denylist WHERE \"%s\" LIKE process || '%%' LIMIT 1", escaped);

  const char *const argv[] = { "magisk", "--sqlite", sqlite_cmd, NULL };

  char result[sizeof("1=1")];
  if (!exec_command(result, sizeof(result), (const char *)path_to_magisk, argv)) {
    LOGE("Failed to execute magisk binary: %s", strerror(errno));

    return false;
  }

  return result[0] != '\0';
}

bool magisk_uid_is_manager(uid_t uid) {
  char pkg[NAME_MAX + 1] = "com.topjohnwu.magisk";

  if (magisk_cache_refresh()) {
    snprintf(pkg, sizeof(pkg), "%s", magisk_cache.manager_pkg);
  } else {
    const char *const argv[] = { "magisk", "--sqlite", "select value from strings where key=\"requester\" limit 1", NULL };

    char output[128];
    if (!exec_command(output, sizeof(output), (const char *)path_to_magisk, argv)) {
      LOGE("Failed to execute magisk binary: %s", strerror(errno));

      return false;
    }

    /* INFO: Only a "value=<pkg>" row names the manager; anything else keeps the default. */
    if (strncmp(output, "value=", strlen("value=")) == 0) {
      char *end = strchr(output, '\n');
      if (end) *end = '\0';

      snprintf(pkg, sizeof(pkg), "%s", output + strlen("value="));
    }
  }

  uid_t manager_uid = uid_from_pkg(pkg);
  if (!manager_uid) {
    LOGE("Failed to retrieve uid for %s", pkg);

    return false;
  }

  return manager_uid == APP_ID(uid);
}
