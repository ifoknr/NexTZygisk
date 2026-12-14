#ifndef MODULE_NAMES_H
#define MODULE_NAMES_H

#include <string.h>

/* INFO: Module load order. Names are unique, so this sort is stable across devices.
           NULL sorts first so a half-built list still has a defined order. */
static inline int module_name_cmp_str(const char *a, const char *b) {
  if (a == NULL && b == NULL) return 0;
  if (a == NULL) return -1;
  if (b == NULL) return 1;

  return strcmp(a, b);
}

#endif /* MODULE_NAMES_H */
