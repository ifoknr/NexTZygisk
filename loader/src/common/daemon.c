#include <stdio.h>
#include <stdlib.h>
#include <stdbool.h>
#include <string.h>

#include <linux/un.h>
#include <pthread.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/time.h>

#include "logging.h"
#include "misc.h"
#include "socket_utils.h"

#include "daemon.h"

#define SOCKET_FILE_NAME LP_SELECT("cp32", "cp64") ".sock"

static int rezygiskd_connect(uint8_t retry) {
  struct sockaddr_un addr = {
    .sun_family = AF_UNIX,
    .sun_path = { 0 }
  };
  /*
    INFO: Application must assume that sun_path can hold _POSIX_PATH_MAX characters.

    Sources:
     - https://pubs.opengroup.org/onlinepubs/009696699/basedefs/sys/un.h.html
  */
  strcpy(addr.sun_path, TMP_PATH "/" SOCKET_FILE_NAME);

  retry++;
  while (--retry) {
    int fd = socket(PF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd == -1) {
      PLOGE("socket");

      return -1;
    }

    int ret = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    if (ret == -1) {
      PLOGE("connect (retry: %d)", retry);

      close(fd);

      if (retry == 1) return -1;

      sleep(1);

      /* INFO: Try again with a new socket; fd is closed here. */
      continue;
    }

    return fd;
  }

  return -1;
}

/* TODO: We should unify all of those */
#define safe_write(fn, name, ret_type)             \
  if (fn == -1) {                                  \
    LOGE("Failed to write " name " to ReZygiskd"); \
                                                   \
    close(fd);                                     \
                                                   \
    ret_type;                                      \
  }

/* INFO: read_loop returns a short count when ReZygiskd hangs up mid-value, so check the full size. */
#define safe_read(fn, size, name, ret_type)         \
  if (fn != (ssize_t)(size)) {                      \
    LOGE("Failed to read " name " from ReZygiskd"); \
                                                    \
    close(fd);                                      \
                                                    \
    ret_type;                                       \
  }

bool rezygiskd_zygote_injected() {
  int fd = rezygiskd_connect(5);
  if (fd == -1) return false;

  safe_write(write_uint8_t(fd, (uint8_t)ZygoteInjected), "ZygoteInjected action", return false);

  close(fd);

  return true;
}

/* INFO: One socket per process for the specialize hot path. Other daemon calls
           stay one-shot. The mutex covers zygote threads that specialize together.
           pthread_atfork closes the fd in the child only; the parent keeps it. */
static int flags_fd = -1;
static pthread_mutex_t flags_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t flags_once = PTHREAD_ONCE_INIT;

static void flags_atfork_prepare(void) {
  pthread_mutex_lock(&flags_mu);
}

static void flags_atfork_parent(void) {
  pthread_mutex_unlock(&flags_mu);
}

static void flags_atfork_child(void) {
  if (flags_fd >= 0) close(flags_fd);

  flags_fd = -1;
  pthread_mutex_init(&flags_mu, NULL);
}

static void flags_atfork_setup(void) {
  pthread_atfork(flags_atfork_prepare, flags_atfork_parent, flags_atfork_child);
}

static void flags_ensure_atfork(void) {
  pthread_once(&flags_once, flags_atfork_setup);
}

void rezygiskd_drop_process_flags(void) {
  flags_ensure_atfork();

  pthread_mutex_lock(&flags_mu);
  if (flags_fd >= 0) close(flags_fd);

  flags_fd = -1;
  pthread_mutex_unlock(&flags_mu);
}

static void flags_bound_io(int fd) {
  struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };

  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

static int flags_exchange(int fd, uid_t uid, const char *process, uint32_t *out) {
  flags_bound_io(fd);

  /* INFO: A peer that closed the socket must return EPIPE, not kill zygote. */
  sigset_t block, old;
  sigemptyset(&block);
  sigaddset(&block, SIGPIPE);
  pthread_sigmask(SIG_BLOCK, &block, &old);

  int rc = 0;
  if (write_uint8_t(fd, (uint8_t)GetProcessFlags) != (ssize_t)sizeof(uint8_t)) rc = -1;
  else if (write_uint32_t(fd, (uint32_t)uid) != (ssize_t)sizeof(uint32_t)) rc = -1;
  else if (write_string(fd, process) == -1) rc = -1;
  else if (read_uint32_t(fd, out) != (ssize_t)sizeof(uint32_t)) rc = -1;

  pthread_sigmask(SIG_SETMASK, &old, NULL);

  return rc;
}

static void flags_close_locked(void) {
  if (flags_fd >= 0) close(flags_fd);

  flags_fd = -1;
}

uint32_t rezygiskd_get_process_flags(uid_t uid, const char *const process) {
  flags_ensure_atfork();

  pthread_mutex_lock(&flags_mu);

  uint32_t res = 0;
  if (flags_fd < 0) flags_fd = rezygiskd_connect(1);
  if (flags_fd < 0) {
    pthread_mutex_unlock(&flags_mu);

    return 0;
  }

  if (flags_exchange(flags_fd, uid, process, &res) != 0) {
    /* INFO: The socket is desynced. Drop it and try once on a new connection. */
    flags_close_locked();
    flags_fd = rezygiskd_connect(1);
    if (flags_fd < 0 || flags_exchange(flags_fd, uid, process, &res) != 0) {
      flags_close_locked();
      pthread_mutex_unlock(&flags_mu);

      return 0;
    }
  }

  pthread_mutex_unlock(&flags_mu);

  return res;
}

void rezygiskd_get_info(struct rezygisk_info *info) {
  /* INFO: Early returns below leave fields untouched, callers must never see garbage. */
  memset(info, 0, sizeof(*info));

  int fd = rezygiskd_connect(1);
  if (fd == -1) {
    info->running = false;

    return;
  }

  info->running = true;

  safe_write(write_uint8_t(fd, (uint8_t)GetInfo), "GetInfo action", return);

  uint32_t flags = 0;
  safe_read(read_uint32_t(fd, &flags), sizeof(flags), "info flags", return);

  if (flags & (1 << 28)) info->root_impl = ROOT_IMPL_APATCH;
  else if (flags & (1 << 29)) info->root_impl = ROOT_IMPL_KERNELSU;
  else if (flags & (1 << 30)) info->root_impl = ROOT_IMPL_MAGISK;
  else info->root_impl = ROOT_IMPL_NONE;

  safe_read(read_uint32_t(fd, (uint32_t *)&info->pid), sizeof(uint32_t), "pid", return);

  safe_read(read_size_t(fd, &info->modules.modules_count), sizeof(size_t), "modules count", return);
  if (info->modules.modules_count == 0) {
    info->modules.modules = NULL;

    close(fd);

    return;
  }

  /* INFO: calloc, so a failure mid-loop never frees uninitialized pointers. */
  info->modules.modules = (char **)calloc(info->modules.modules_count, sizeof(char *));
  if (!info->modules.modules) {
    PLOGE("allocating modules name memory");

    info->modules.modules_count = 0;

    close(fd);

    return;
  }

  for (size_t i = 0; i < info->modules.modules_count; i++) {
    char *module_name = read_string(fd);
    if (module_name == NULL) {
      PLOGE("reading module name");

      goto info_cleanup;
    }

    char module_path[PATH_MAX];
    snprintf(module_path, sizeof(module_path), "/data/adb/modules/%s/module.prop", module_name);

    free(module_name);

    FILE *module_prop = fopen(module_path, "r");
    if (!module_prop) {
      PLOGE("failed to open module prop file %s", module_path);

      goto info_cleanup;
    }

    info->modules.modules[i] = NULL;

    char line[1024];
    while (fgets(line, sizeof(line), module_prop) != NULL) {
      if (strncmp(line, "name=", strlen("name=")) != 0) continue;

      size_t name_len = strlen(line + strlen("name="));
      if (name_len == 0 || line[name_len + strlen("name=") - 1] != '\n') {
        LOGE("Invalid module name in %s", module_path);

        fclose(module_prop);

        goto info_cleanup;
      }

      info->modules.modules[i] = strndup(line + strlen("name="), name_len - 1);
      if (info->modules.modules[i] == NULL) {
        PLOGE("allocate memory for module name from %s", module_path);

        fclose(module_prop);

        goto info_cleanup;
      }

      break;
    }

    if (info->modules.modules[i] == NULL) {
      PLOGE("failed to read module name from %s", module_path);

      fclose(module_prop);

      goto info_cleanup;
    }

    fclose(module_prop);

    continue;

    info_cleanup:
      info->modules.modules_count = i;
      free_rezygisk_info(info);

      break;
  }

  close(fd);
}

void free_rezygisk_info(struct rezygisk_info *info) {
  for (size_t i = 0; i < info->modules.modules_count; i++) {
    free(info->modules.modules[i]);
  }

  free(info->modules.modules);
  info->modules.modules = NULL;
  info->modules.modules_count = 0;
}

bool rezygiskd_read_modules(struct zygisk_modules *modules) {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return false;

  safe_write(write_uint8_t(fd, (uint8_t)ReadModules), "ReadModules action", return false);

  size_t len = 0;
  safe_read(read_size_t(fd, &len), sizeof(len), "modules count", return false);

  modules->modules = malloc(len * sizeof(char *));
  if (!modules->modules) {
    PLOGE("allocating modules name memory");

    close(fd);

    return false;
  }
  modules->modules_count = len;

  for (size_t i = 0; i < len; i++) {
    char *lib_path = read_string(fd);
    if (!lib_path) {
      PLOGE("reading module lib_path");

      modules->modules_count = i;
      free_modules(modules);

      close(fd);

      return false;
    }

    modules->modules[i] = lib_path;
  }

  close(fd);

  return true;
}

void free_modules(struct zygisk_modules *modules) {
  for (size_t i = 0; i < modules->modules_count; i++) {
    free(modules->modules[i]);
  }

  free(modules->modules);
  modules->modules = NULL;
  modules->modules_count = 0;
}

int rezygiskd_connect_companion(size_t index) {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return -1;

  safe_write(write_uint8_t(fd, (uint8_t)RequestCompanionSocket), "RequestCompanionSocket action", return -1);
  safe_write(write_size_t(fd, index), "companion index", return -1);

  uint8_t res = 0;
  safe_read(read_uint8_t(fd, &res), sizeof(res), "companion socket result", return -1);

  if (res == 1) return fd;
  else {
    close(fd);

    return -1;
  }
}

int rezygiskd_get_module_dir(size_t index) {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return -1;

  safe_write(write_uint8_t(fd, (uint8_t)GetModuleDir), "GetModuleDir action", return -1);
  safe_write(write_size_t(fd, index), "module index", return -1);

  int dirfd = read_fd(fd);

  close(fd);

  return dirfd;
}

void rezygiskd_zygote_restart() {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return;

  safe_write(write_uint8_t(fd, (uint8_t)ZygoteRestart), "ZygoteRestart action", return);

  close(fd);
}

bool rezygiskd_update_mns(enum mount_namespace_state nms_state, char *buf, size_t buf_size) {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return false;

  safe_write(write_uint8_t(fd, (uint8_t)UpdateMountNamespace), "UpdateMountNamespace action", return false);
  safe_write(write_uint32_t(fd, (uint32_t)getpid()), "pid", return false);
  safe_write(write_uint8_t(fd, (uint8_t)nms_state), "mount namespace state", return false);

  uint32_t target_pid = 0;
  safe_read(read_uint32_t(fd, &target_pid), sizeof(target_pid), "target pid", return false);

  uint32_t target_fd = 0;
  safe_read(read_uint32_t(fd, &target_fd), sizeof(target_fd), "target fd", return false);

  if (target_fd == 0) {
    LOGE("Failed to get target fd");

    close(fd);

    return false;
  }

  snprintf(buf, buf_size, "/proc/%u/fd/%u", target_pid, target_fd);

  close(fd);

  return true;
}

bool rezygiskd_remove_module(size_t index) {
  int fd = rezygiskd_connect(1);
  if (fd == -1) return false;

  safe_write(write_uint8_t(fd, (uint8_t)RemoveModule), "RemoveModule action", return false);
  safe_write(write_size_t(fd, index), "module index", return false);

  uint8_t res = 0;
  safe_read(read_uint8_t(fd, &res), sizeof(res), "remove module result", return false);

  close(fd);

  return res == 1;
}

#undef safe_read
#undef safe_write
