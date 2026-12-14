#ifndef DENYLIST_MATCH_H
#define DENYLIST_MATCH_H

#include <ctype.h>
#include <stdbool.h>
#include <string.h>

#include "constants.h"

/* INFO: SQLite LIKE: ASCII case-insensitive, '%' matches any sequence, '_' any char.
           Extracted so host tests can run the same function the daemon uses. */
static inline bool sqlite_like(const char *pattern, const char *str) {
  const char *star_pattern = NULL;
  const char *star_str = NULL;

  while (*str) {
    if (*pattern == '%') {
      while (*pattern == '%') pattern++;
      if (*pattern == '\0') return true;

      star_pattern = pattern;
      star_str = str;

      continue;
    }

    if (*pattern != '\0' && (*pattern == '_' || tolower((unsigned char)*pattern) == tolower((unsigned char)*str))) {
      pattern++;
      str++;

      continue;
    }

    if (star_pattern) {
      pattern = star_pattern;
      str = ++star_str;

      continue;
    }

    return false;
  }

  while (*pattern == '%') pattern++;

  return *pattern == '\0';
}

/* INFO: Mirrors `"<process>" LIKE process || '%'`: the denylist entry is a prefix pattern. */
static inline bool denylist_entry_matches(const char *entry, const char *process) {
  size_t entry_len = strlen(entry);

  char pattern[PROCESS_NAME_MAX_LEN + 2];
  if (entry_len + 2 > sizeof(pattern)) return false;

  memcpy(pattern, entry, entry_len);
  pattern[entry_len] = '%';
  pattern[entry_len + 1] = '\0';

  return sqlite_like(pattern, process);
}

#endif /* DENYLIST_MATCH_H */
