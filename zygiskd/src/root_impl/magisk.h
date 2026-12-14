#ifndef MAGISK_H
#define MAGISK_H

#include "common.h"

void magisk_get_existence(struct root_impl_state *state);

bool magisk_uid_granted_root(uid_t uid);

bool magisk_uid_should_umount(const char *const process);

bool magisk_uid_is_manager(uid_t uid);

void magisk_new_request(void);

/* INFO: Sticky until a later cache reload succeeds. The daemon publishes it once per change. */
bool magisk_sqlite_fallback(void);

#endif
