#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>

#include <linux/limits.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "constants.h"
#include "module_names.h"
#include "root_impl/common.h"
#include "root_impl/magisk.h"
#include "utils.h"

struct Module {
  char *name;
  int lib_fd;
  int companion;
  pid_t companion_pid;
  /* INFO: Set while a worker is spawning this module's companion. Not a condvar:
             the struct is memmove'd when a module is removed. */
  int spawning;
};

struct Context {
  struct Module *modules;
  size_t len;
};

struct rzd_msg_header {
  uint8_t cmd;
  uint32_t len;
  char data[0];
} __attribute__((packed));

struct rzd_info_payload {
  char impl[LONGEST_ROOT_IMPL_NAME];
  uint32_t modules_count;
  char data[0];
} __attribute__((packed));

#define PATH_MODULES_DIR "/data/adb/modules"
#define TMP_PATH "/data/adb/rezygisk"
#define CONTROLLER_SOCKET TMP_PATH "/init_monitor"
#define PATH_CP_NAME TMP_PATH "/" LP_SELECT("cp32.sock", "cp64.sock")
#define ZYGISKD_FILE PATH_MODULES_DIR "/rezygisk/bin/zygiskd" LP_SELECT("32", "64")
#define ZYGISKD_PATH "/data/adb/modules/rezygisk/bin/zygiskd" LP_SELECT("32", "64")

/* INFO: GetProcessFlags slower than this is counted for the WebUI. */
#define SLOW_FLAGS_MS 20

static struct Context *live_context = NULL;
static pthread_mutex_t modules_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t modules_cv = PTHREAD_COND_INITIALIZER;
static int companion_jobs = 0;
static unsigned int zygote_generation = 0;
static char *restrict *daemon_argv = NULL;

static bool status_fallback = false;
static uint32_t status_slow_count = 0;
static char status_slow_name[PROCESS_NAME_MAX_LEN] = { 0 };

/* INFO: GetProcessFlags stays on a long-lived socket, so it cannot run on the
           accept thread or that thread would block until zygote disconnects.
           The lock keeps cache reloads single-threaded. first_process is the
           same flag the accept loop used to own. */
static struct root_impl flags_impl;
static bool flags_first_process = true;
static pthread_mutex_t flags_work_lock = PTHREAD_MUTEX_INITIALIZER;
static int flags_sessions = 0;
#define FLAGS_SESSION_MAX 8

#ifdef __aarch64__
  #define ARCH_STR "arm64-v8a"
#elif __arm__
  #define ARCH_STR "armeabi-v7a"
#elif __x86_64__
  #define ARCH_STR "x86_64"
#elif __i386__
  #define ARCH_STR "x86"
#else
  #error "Unsupported architecture"
  #define ARCH_STR "unknown"
#endif

static int module_entry_cmp(const void *a, const void *b) {
  const struct Module *ma = a;
  const struct Module *mb = b;

  return module_name_cmp_str(ma->name, mb->name);
}

/* WARNING: Dynamic memory based */
static void load_modules(struct Context *restrict context) {
  context->len = 0;
  context->modules = NULL;

  DIR *dir = opendir(PATH_MODULES_DIR);
  if (dir == NULL) {
    LOGE("Failed opening modules directory: %s.", PATH_MODULES_DIR);

    return;
  }

  LOGI("Loading modules for architecture: " ARCH_STR);

  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    /* INFO: Some filesystems leave d_type as DT_UNKNOWN. Confirm with stat
               instead of skipping a real module directory. */
    if (entry->d_type != DT_DIR && entry->d_type != DT_UNKNOWN) continue;
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0 || strcmp(entry->d_name, "rezygisk") == 0) continue;

    if (entry->d_type == DT_UNKNOWN) {
      char dir_path[PATH_MAX];
      snprintf(dir_path, sizeof(dir_path), "%s/%s", PATH_MODULES_DIR, entry->d_name);

      struct stat st;
      if (stat(dir_path, &st) == -1 || !S_ISDIR(st.st_mode)) continue;
    }

    char *name = entry->d_name;
    char so_path[PATH_MAX];
    snprintf(so_path, PATH_MAX, "/data/adb/modules/%s/zygisk/" ARCH_STR ".so", name);

    if (access(so_path, R_OK) == -1) continue;

    char disabled[PATH_MAX];
    snprintf(disabled, PATH_MAX, "/data/adb/modules/%s/disable", name);

    if (access(disabled, F_OK) == 0) continue;

    /* INFO: Magisk's remove marker means the module is pending uninstall. */
    char removed[PATH_MAX];
    snprintf(removed, PATH_MAX, "/data/adb/modules/%s/remove", name);

    if (access(removed, F_OK) == 0) continue;

    int lib_fd = open(so_path, O_RDONLY | O_CLOEXEC);
    if (lib_fd == -1) {
      LOGE("Failed loading module \"%s\"", name);

      continue;
    }

    struct Module *tmp_modules = realloc(context->modules, (context->len + 1) * sizeof(struct Module));
    if (tmp_modules == NULL) {
      LOGE("Failed reallocating memory for modules.");

      close(lib_fd);

      for (size_t i = 0; i < context->len; i++) {
        free(context->modules[i].name);
        if (context->modules[i].companion >= 0) close(context->modules[i].companion);
        if (context->modules[i].lib_fd >= 0) close(context->modules[i].lib_fd);
      }

      free(context->modules);
      context->modules = NULL;
      context->len = 0;

      closedir(dir);

      return;
    }
    context->modules = tmp_modules;

    context->modules[context->len].name = strdup(name);
    if (context->modules[context->len].name == NULL) {
      LOGE("Failed to strdup for the module \"%s\": %s", name, strerror(errno));

      close(lib_fd);

      for (size_t i = 0; i < context->len; i++) {
        free(context->modules[i].name);
        if (context->modules[i].companion >= 0) close(context->modules[i].companion);
        if (context->modules[i].lib_fd >= 0) close(context->modules[i].lib_fd);
      }

      free(context->modules);
      context->modules = NULL;
      context->len = 0;

      closedir(dir);

      return;
    }

    context->modules[context->len].lib_fd = lib_fd;
    context->modules[context->len].companion = -1;
    context->modules[context->len].companion_pid = 0;
    context->modules[context->len].spawning = 0;
    context->len++;
  }

  closedir(dir);

  if (context->len > 1) {
    qsort(context->modules, context->len, sizeof(struct Module), module_entry_cmp);
  }
}

static void free_modules(struct Context *restrict context) {
  for (size_t i = 0; i < context->len; i++) {
    free(context->modules[i].name);
    if (context->modules[i].companion >= 0) close(context->modules[i].companion);
    if (context->modules[i].companion_pid > 0) {
      kill(context->modules[i].companion_pid, SIGKILL);

      int status = 0;
      pid_t reaped;
      do {
        reaped = waitpid(context->modules[i].companion_pid, &status, 0);
      } while (reaped == -1 && errno == EINTR);
    }
    if (context->modules[i].lib_fd >= 0) close(context->modules[i].lib_fd);
  }

  free(context->modules);
}

static int create_daemon_socket(void) {
  set_socket_create_context("u:r:zygote:s0");

  return unix_listener_from_path(PATH_CP_NAME);
}

/* INFO: ReZygiskd serves one client at a time, so a client that connects and then
           stalls would block every app launch behind it. The timeout bounds that. */
#define CLIENT_IO_TIMEOUT_SEC 2

static void set_client_timeout(int fd, time_t seconds) {
  struct timeval tv = { .tv_sec = seconds, .tv_usec = 0 };

  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) == -1 ||
      setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) == -1)
    LOGW("Failed setting client socket timeout: %s", strerror(errno));
}

/* INFO: A companion runs the module's own constructors in dlopen before it answers. One
           that hangs there must not stop ReZygiskd, so its answer has a deadline too. The
           timeout stays on the socket, so later fd hand-offs can't block forever either. */
#define COMPANION_IO_TIMEOUT_SEC 5

/* INFO: Stop one module's constructor output from growing without bound. */
#define COMPANION_LOG_MAX ((off_t)256 * 1024)

struct companion_exec {
  volatile int error;
  const char *path;
  char *const *argv;
  char *const *envp;
  int socket_fd;
  int log_fd;
};

/* INFO: Runs in the CLONE_VM child. Only syscalls: libc after fork can deadlock
           on a mutex another thread still owns. Same work as posix_spawn file
           actions: clear CLOEXEC on the socket, dup the log onto stdout/stderr. */
static int companion_exec_child(void *raw) {
  struct companion_exec *ex = raw;

  long fl = syscall(SYS_fcntl, ex->socket_fd, F_GETFD);
  if (fl < 0 || syscall(SYS_fcntl, ex->socket_fd, F_SETFD, (int)(fl & ~(long)FD_CLOEXEC)) == -1) {
    ex->error = errno;

    syscall(SYS_exit, 127);
  }

  if (ex->log_fd >= 0) {
    if (ex->log_fd != STDOUT_FILENO)
      (void)syscall(SYS_dup3, ex->log_fd, STDOUT_FILENO, 0);

    if (ex->log_fd != STDERR_FILENO)
      (void)syscall(SYS_dup3, ex->log_fd, STDERR_FILENO, 0);

    if (ex->log_fd != STDOUT_FILENO && ex->log_fd != STDERR_FILENO)
      (void)syscall(SYS_close, ex->log_fd);
  }

  syscall(SYS_execve, ex->path, ex->argv, ex->envp);
  ex->error = errno;
  syscall(SYS_exit, 127);

  return 127;
}

static void reap_failed_companion(pid_t pid) {
  int status = 0;
  pid_t reaped;

  do {
    reaped = waitpid(pid, &status, 0);
  } while (reaped == -1 && errno == EINTR);

  (void)status;
}

/* INFO: The companion is our child. Close its socket and take the process with
           it, or a failed handshake leaves a zombie until the next boot. */
static void abandon_companion(pid_t pid) {
  if (pid <= 0) return;

  kill(pid, SIGKILL);
  reap_failed_companion(pid);
}

static int open_companion_log(const char *name) {
  char safe[256];
  size_t j = 0;
  for (size_t i = 0; name[i] != '\0' && j + 1 < sizeof(safe); i++) {
    unsigned char c = (unsigned char)name[i];
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')
      safe[j++] = (char)c;
    else
      safe[j++] = '_';
  }
  safe[j] = '\0';
  if (j == 0) snprintf(safe, sizeof(safe), "module");

  char path[PATH_MAX];
  int written = snprintf(path, sizeof(path), "%s/companion-%s.log", TMP_PATH, safe);
  if (written < 0 || (size_t)written >= sizeof(path)) return -1;

  int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, (mode_t)0644);
  if (fd < 0) return -1;

  struct stat st;
  if (fstat(fd, &st) == 0 && st.st_size >= COMPANION_LOG_MAX) {
    close(fd);

    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, (mode_t)0644);
  }

  return fd;
}

static int spawn_companion(char *restrict argv[], char *restrict name, int lib_fd, pid_t *out_pid) {
  if (out_pid) *out_pid = 0;

  int sockets[2];
  /* INFO: CLOEXEC so sibling companions don't hold each other's sockets. The
             child clears the flag on its copy before exec. */
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) == -1) {
    LOGE("Failed creating socket pair.");

    return -1;
  }

  int daemon_fd = sockets[0];
  int companion_fd = sockets[1];

  char *process = argv[0];
  char nice_name[256];
  char *last = strrchr(process, '/');
  if (last == NULL) {
    snprintf(nice_name, sizeof(nice_name), "%s", process);
  } else {
    snprintf(nice_name, sizeof(nice_name), "%s", last + 1);
  }

  char process_name[256];
  snprintf(process_name, sizeof(process_name), "%s-%s", nice_name, name);

  char companion_fd_str[32];
  snprintf(companion_fd_str, sizeof(companion_fd_str), "%d", companion_fd);

  char companion[] = "companion";
  char *eargv[] = { process_name, companion, companion_fd_str, NULL };

  /* INFO: Open the log here. The child only dup2s it, so it never calls open. */
  int log_fd = open_companion_log(name);

  /* INFO: Bind these before clone. The child shares this mapping and must not
             enter the dynamic linker. */
  (void)errno;
  (void)syscall(SYS_getpid);

  struct companion_exec ex = {
    .error = 0,
    .path = ZYGISKD_PATH,
    .argv = eargv,
    .envp = environ,
    .socket_fd = companion_fd,
    .log_fd = log_fd
  };

  /* INFO: bionic posix_spawn fork()s when file actions are set, then calls
             sigaction before exec. That child can deadlock on a mutex held by
             another thread. CLONE_VM|CLONE_VFORK copies the fd table and shares
             memory only until exec; the child issues syscalls and nothing else.
             There is no intermediate process to wait for. This child is the
             companion, so a successful spawn is not waited on. */
  __attribute__((aligned(16))) char stack[8192];
  pid_t pid = clone(companion_exec_child, stack + sizeof(stack), CLONE_VM | CLONE_VFORK | SIGCHLD, &ex);

  if (log_fd >= 0) close(log_fd);
  close(companion_fd);

  if (pid < 0) {
    LOGE("Failed spawning companion: %s", strerror(errno));

    close(daemon_fd);

    return -1;
  }

  if (ex.error != 0) {
    LOGE("Failed executing companion: %s", strerror(ex.error));

    abandon_companion(pid);
    close(daemon_fd);

    return -1;
  }

  set_client_timeout(daemon_fd, COMPANION_IO_TIMEOUT_SEC);

  if (write_string(daemon_fd, name) == -1) {
    LOGE("Failed writing module name.");

    close(daemon_fd);
    abandon_companion(pid);

    return -1;
  }

  if (write_fd(daemon_fd, lib_fd) == -1) {
    LOGE("Failed sending library fd.");

    close(daemon_fd);
    abandon_companion(pid);

    return -1;
  }

  uint8_t response = 0;
  ssize_t ret = read_uint8_t(daemon_fd, &response);
  if (ret <= 0) {
    LOGE("Failed reading companion response.");

    close(daemon_fd);
    abandon_companion(pid);

    return -1;
  }

  switch (response) {
    /* INFO: Even without any entry, we should still just deal with it */
    case 0: {
      close(daemon_fd);
      abandon_companion(pid);

      return -2;
    }
    case 1: {
      if (out_pid) *out_pid = pid;

      return daemon_fd;
    }
    /* INFO: Unknown response, the companion is unusable, so release the socket. */
    default: {
      close(daemon_fd);
      abandon_companion(pid);

      return -1;
    }
  }
}

static void drop_companion(struct Module *module) {
  if (!module) return;

  if (module->companion >= 0) {
    close(module->companion);
    module->companion = -1;
  }

  abandon_companion(module->companion_pid);
  module->companion_pid = 0;
}

static struct Module *find_module_by_name(struct Context *ctx, const char *name) {
  if (!ctx) return NULL;

  for (size_t i = 0; i < ctx->len; i++) {
    if (ctx->modules[i].name && strcmp(ctx->modules[i].name, name) == 0) return &ctx->modules[i];
  }

  return NULL;
}

static void publish_daemon_stats(void) {
  size_t name_len = strlen(status_slow_name) + 1;
  size_t payload = 1 + sizeof(uint32_t) + name_len;
  struct rzd_msg_header *message = malloc(sizeof(*message) + payload);
  if (!message) {
    LOGE("Failed allocating stats message");

    return;
  }

  message->cmd = DAEMON_SET_STATS;
  message->len = (uint32_t)payload;
  message->data[0] = status_fallback ? 1 : 0;
  memcpy(message->data + 1, &status_slow_count, sizeof(status_slow_count));
  memcpy(message->data + 1 + sizeof(uint32_t), status_slow_name, name_len);

  unix_datagram_sendto(CONTROLLER_SOCKET, message, sizeof(*message) + payload);
  free(message);
}

static void note_slow_request(const char *process) {
  if (status_slow_count < UINT32_MAX) status_slow_count++;

  snprintf(status_slow_name, sizeof(status_slow_name), "%s", process ? process : "");
  publish_daemon_stats();
}

/* INFO: The action byte was already consumed. Returns false when the socket
           can no longer carry another request. Caller holds flags_work_lock. */
static bool serve_process_flags(int client_fd) {
  uint32_t uid = 0;
  ssize_t ret = read_uint32_t(client_fd, &uid);
  if (ret != (ssize_t)sizeof(uid)) {
    LOGE("Failed to read uid in GetProcessFlags: Expected %zu, got %zd\n", sizeof(uid), ret);
    write_uint32_t(client_fd, 0);

    return false;
  }

  char process[PROCESS_NAME_MAX_LEN];
  ret = read_string(client_fd, process, sizeof(process));
  if (ret == -1) {
    LOGE("Failed reading process name.");
    write_uint32_t(client_fd, 0);

    return false;
  }

  struct timespec flags_start;
  clock_gettime(CLOCK_MONOTONIC, &flags_start);

  uint32_t flags = 0;
  if (flags_first_process) {
    flags |= PROCESS_IS_FIRST_STARTED;

    flags_first_process = false;
  }

  root_impl_new_request();

  if (uid_is_manager(uid)) {
    flags |= PROCESS_IS_MANAGER;
  } else {
    if (uid_granted_root(uid)) {
      flags |= PROCESS_GRANTED_ROOT;
    }
    if (uid_should_umount(uid, (const char *const)process)) {
      flags |= PROCESS_ON_DENYLIST;
    }
  }

  switch (flags_impl.impl) {
    case None: { break; }
    case Multiple: { break; }
    case KernelSU: {
      flags |= PROCESS_ROOT_IS_KSU;

      break;
    }
    case APatch: {
      flags |= PROCESS_ROOT_IS_APATCH;

      break;
    }
    case Magisk: {
      flags |= PROCESS_ROOT_IS_MAGISK;

      break;
    }
  }

  struct timespec flags_end;
  clock_gettime(CLOCK_MONOTONIC, &flags_end);

  long flags_ms = (long)(flags_end.tv_sec - flags_start.tv_sec) * 1000L + (flags_end.tv_nsec - flags_start.tv_nsec) / 1000000L;
#ifdef DEBUG
  long flags_us = (long)(flags_end.tv_sec - flags_start.tv_sec) * 1000000L + (flags_end.tv_nsec - flags_start.tv_nsec) / 1000L;
  LOGI("GetProcessFlags for uid %u (%s) took %ld us\n", uid, process, flags_us);
#endif
  if (flags_ms < 0) flags_ms = 0;

  bool fallback_now = flags_impl.impl == Magisk && magisk_sqlite_fallback();
  bool fallback_changed = fallback_now != status_fallback;
  status_fallback = fallback_now;

  if (flags_ms >= SLOW_FLAGS_MS) {
    LOGW("GetProcessFlags for uid %u (%s) took %ld ms\n", uid, process, flags_ms);
    note_slow_request(process);
  } else if (fallback_changed) {
    publish_daemon_stats();
  }

  ret = write_uint32_t(client_fd, flags);
  if (ret != (ssize_t)sizeof(flags)) {
    LOGE("Failed to sent flags in GetProcessFlags: Expected %zu, got %zd\n", sizeof(flags), ret);

    return false;
  }

  return true;
}

/* INFO: Zygote keeps this fd open across app launches. Waiting for the next
           request must not use the short I/O timeout, or the peer is closed
           while zygote still writes to it. */
static void *flags_session_thread(void *arg) {
  int fd = *(int *)arg;
  free(arg);

  for (;;) {
    pthread_mutex_lock(&flags_work_lock);
    bool ok = serve_process_flags(fd);
    pthread_mutex_unlock(&flags_work_lock);
    if (!ok) break;

    set_client_timeout(fd, 0);

    uint8_t action = 0;
    ssize_t n = read_uint8_t(fd, &action);
    if (n != (ssize_t)sizeof(action) || action != (uint8_t)GetProcessFlags) break;

    set_client_timeout(fd, CLIENT_IO_TIMEOUT_SEC);
  }

  close(fd);

  pthread_mutex_lock(&flags_work_lock);
  if (flags_sessions > 0) flags_sessions--;
  pthread_mutex_unlock(&flags_work_lock);

  return NULL;
}

static void publish_module_unloaded(const char *name) {
  size_t name_len = strlen(name) + 1;
  struct rzd_msg_header *message = malloc(sizeof(*message) + name_len);
  if (!message) {
    LOGE("Failed allocating module-unloaded message");

    return;
  }

  message->cmd = DAEMON_MODULE_UNLOADED;
  message->len = (uint32_t)name_len;
  memcpy(message->data, name, name_len);

  unix_datagram_sendto(CONTROLLER_SOCKET, message, sizeof(*message) + name_len);
  free(message);
}

struct companion_request {
  int client_fd;
  char *name;
  int lib_fd;
  unsigned int generation;
};

static void *companion_request_thread(void *arg) {
  struct companion_request *req = arg;

  pthread_mutex_lock(&modules_lock);

  struct Module *module = find_module_by_name(live_context, req->name);
  while (module && module->spawning) {
    pthread_cond_wait(&modules_cv, &modules_lock);
    module = find_module_by_name(live_context, req->name);
  }

  if (!module) {
    pthread_mutex_unlock(&modules_lock);
    write_uint8_t(req->client_fd, 0);

    goto out;
  }

  if (module->companion >= 0 && check_unix_socket(module->companion, false)) {
    set_client_timeout(req->client_fd, 0);
    if (write_fd(module->companion, req->client_fd) == -1) {
      write_uint8_t(req->client_fd, 0);
      drop_companion(module);
    }

    pthread_mutex_unlock(&modules_lock);

    goto out;
  }

  if (module->companion >= 0) drop_companion(module);

  module->spawning = 1;
  pthread_mutex_unlock(&modules_lock);

  pid_t child = 0;
  int companion = spawn_companion(daemon_argv, req->name, req->lib_fd, &child);

  pthread_mutex_lock(&modules_lock);
  module = find_module_by_name(live_context, req->name);
  if (module && zygote_generation == req->generation && module->companion < 0) {
    module->companion = companion;
    module->companion_pid = child;
    companion = -1;
    child = 0;
  }

  if (module) module->spawning = 0;
  pthread_cond_broadcast(&modules_cv);

  int send_fd = (module && zygote_generation == req->generation) ? module->companion : -1;
  if (send_fd >= 0) {
    set_client_timeout(req->client_fd, 0);
    if (write_fd(send_fd, req->client_fd) == -1) {
      write_uint8_t(req->client_fd, 0);
      if (module) drop_companion(module);
    }
  } else {
    write_uint8_t(req->client_fd, 0);
  }

  pthread_mutex_unlock(&modules_lock);

  if (companion >= 0) close(companion);
  abandon_companion(child);

  out:
    close(req->client_fd);
    if (req->lib_fd >= 0) close(req->lib_fd);
    free(req->name);
    free(req);

    pthread_mutex_lock(&modules_lock);
    if (companion_jobs > 0) companion_jobs--;
    pthread_cond_broadcast(&modules_cv);
    pthread_mutex_unlock(&modules_lock);

    return NULL;
}

/* WARNING: Dynamic memory based */
void zygiskd_start(char *restrict argv[]) {
  daemon_argv = argv;

  /* INFO: When implementation is None or Multiple, it won't set the values
            for the context, causing it to have garbage values. In response
            to that, "= { 0 }" is used to ensure that the values are clean. */
  struct Context context = { 0 };

  /* INFO: Latch the user's unmount choice at startup, so it stays consistent until reboot. */
  if (is_umount_disabled()) LOGW("Root unmount is disabled by the user (%s)\n", UMOUNT_DISABLED_FILE);

  struct root_impl impl;
  get_impl(&impl);
  if (impl.impl == None || impl.impl == Multiple) {
    const char *msg = NULL;
    if (impl.impl == None) msg = "Unsupported environment: Unknown root implementation";
    else msg = "Unsupported environment: Multiple root implementations found";

    LOGE("%s", msg);

    size_t err_len = strlen(msg) + 1;

    struct rzd_msg_header *message = malloc(sizeof(struct rzd_msg_header) + err_len);
    if (message == NULL) {
      LOGE("Failed allocating error info message: %s", strerror(errno));

      exit(EXIT_FAILURE);
    }

    message->cmd = DAEMON_SET_ERROR_INFO;
    message->len = (uint32_t)err_len;
    memcpy(message->data, msg, err_len);

    unix_datagram_sendto(CONTROLLER_SOCKET, message, sizeof(struct rzd_msg_header) + err_len);
    free(message);

    exit(EXIT_FAILURE);
  } else {
    load_modules(&context);

    size_t info_len = sizeof(struct rzd_info_payload);
    for (size_t i = 0; i < context.len; i++) {
      info_len += strlen(context.modules[i].name) + 1;
    }

    struct rzd_msg_header *message = malloc(sizeof(struct rzd_msg_header) + info_len);
    if (message == NULL) {
      LOGE("Failed allocating info message: %s", strerror(errno));

      free_modules(&context);
      root_impl_cleanup();

      return;
    }

    message->cmd = DAEMON_SET_INFO;
    message->len = (uint32_t)info_len;

    struct rzd_info_payload *info = (void *)message->data;
    stringify_root_impl_name(impl, info->impl);
    info->modules_count = (uint32_t)context.len;

    char *raw_payload = info->data;
    for (size_t i = 0; i < context.len; i++) {
      size_t module_name_len = strlen(context.modules[i].name);
      memcpy(raw_payload, context.modules[i].name, module_name_len + 1);
      raw_payload += module_name_len + 1;
    }

    unix_datagram_sendto(CONTROLLER_SOCKET, message, sizeof(struct rzd_msg_header) + info_len);
    free(message);

    LOGI("Sent root implementation and modules information to controller socket");
  }

  int socket_fd = create_daemon_socket();
  if (socket_fd == -1) {
    LOGE("Failed creating daemon socket");

    free_modules(&context);

    root_impl_cleanup();

    return;
  }

  struct sigaction sa = { .sa_handler = SIG_IGN };
  sigaction(SIGPIPE, &sa, NULL);

  live_context = &context;
  flags_impl = impl;
  flags_first_process = true;

  while (1) {
    int client_fd = accept4(socket_fd, NULL, NULL, SOCK_CLOEXEC);
    if (client_fd == -1) {
      /* INFO: Transient errors must not take the daemon down. */
      if (errno == EINTR || errno == ECONNABORTED) continue;

      LOGE("accept: %s", strerror(errno));

      break;
    }

    set_client_timeout(client_fd, CLIENT_IO_TIMEOUT_SEC);

    /* INFO: A single misbehaving client (e.g. killed between connect and write)
               must not stop ReZygiskd for every other process until reboot. */
    uint8_t action8 = 0;
    ssize_t len = read_uint8_t(client_fd, &action8);
    if (len == -1) {
      LOGE("read: %s", strerror(errno));

      close(client_fd);

      continue;
    } else if (len == 0) {
      LOGI("Client disconnected");

      close(client_fd);

      continue;
    }

    enum DaemonSocketAction action = (enum DaemonSocketAction)action8;

    switch (action) {
      case ZygoteInjected: {
        struct rzd_msg_header hdr = {
          .cmd = ZYGOTE_INJECTED,
          .len = 0
        };
        unix_datagram_sendto(CONTROLLER_SOCKET, &hdr, sizeof(hdr));

        break;
      }
      case ZygoteRestart: {
        pthread_mutex_lock(&modules_lock);
        zygote_generation++;
        for (size_t i = 0; i < context.len; i++) drop_companion(&context.modules[i]);
        pthread_cond_broadcast(&modules_cv);
        pthread_mutex_unlock(&modules_lock);

        break;
      }
      case GetProcessFlags: {
        /* INFO: Hand the socket to a session thread and do not close it here.
                   Closing it while zygote keeps writing raises SIGPIPE there. */
        pthread_mutex_lock(&flags_work_lock);
        bool room = flags_sessions < FLAGS_SESSION_MAX;
        if (room) flags_sessions++;
        pthread_mutex_unlock(&flags_work_lock);

        if (room) {
          int *fd_slot = malloc(sizeof(int));
          if (fd_slot) {
            *fd_slot = client_fd;

            pthread_t thread;
            if (pthread_create(&thread, NULL, flags_session_thread, fd_slot) == 0) {
              pthread_detach(thread);
              client_fd = -1;

              break;
            }

            free(fd_slot);
          }

          pthread_mutex_lock(&flags_work_lock);
          if (flags_sessions > 0) flags_sessions--;
          pthread_mutex_unlock(&flags_work_lock);
        }

        pthread_mutex_lock(&flags_work_lock);
        serve_process_flags(client_fd);
        pthread_mutex_unlock(&flags_work_lock);

        break;
      }
      case GetInfo: {
        uint32_t flags = 0;

        switch (impl.impl) {
          case None: { break; }
          case Multiple: { break; }
          case KernelSU: {
            flags |= PROCESS_ROOT_IS_KSU;

            break;
          }
          case APatch: {
            flags |= PROCESS_ROOT_IS_APATCH;

            break;
          }
          case Magisk: {
            flags |= PROCESS_ROOT_IS_MAGISK;

            break;
          }
        }

        ssize_t ret = write_uint32_t(client_fd, flags);
        ASSURE_SIZE_WRITE("GetInfo", "flags", ret, sizeof(flags), break);

        /* TODO: Use pid_t */
        uint32_t pid = (uint32_t)getpid();
        ret = write_uint32_t(client_fd, pid);
        ASSURE_SIZE_WRITE("GetInfo", "pid", ret, sizeof(pid), break);

        /* INFO: Copy names under the lock, then write without it, so a companion
                   worker is not stuck behind a slow client. */
        pthread_mutex_lock(&modules_lock);
        size_t modules_len = context.len;
        size_t names_alloc = modules_len;
        char **names = NULL;
        if (modules_len > 0) {
          names = calloc(modules_len, sizeof(char *));
          if (!names) {
            modules_len = 0;
            names_alloc = 0;
          } else {
            for (size_t i = 0; i < modules_len; i++) {
              const char *module_name = context.modules[i].name ? context.modules[i].name : "";
              names[i] = strdup(module_name);
              if (!names[i]) {
                modules_len = i;

                break;
              }
            }
          }
        }
        pthread_mutex_unlock(&modules_lock);

        ret = write_size_t(client_fd, modules_len);
        if (ret != (ssize_t)sizeof(modules_len)) {
          LOGE("Failed to sent modules_len in GetInfo: Expected %zu, got %zd\n", sizeof(modules_len), ret);

          goto info_names_free;
        }

        for (size_t i = 0; i < modules_len; i++) {
          ret = write_string(client_fd, names[i]);
          if (ret == -1) {
            LOGE("Failed writing module name.");

            break;
          }
        }

        info_names_free:
          if (names) {
            for (size_t i = 0; i < names_alloc; i++) free(names[i]);
            free(names);
          }

        break;
      }
      case ReadModules: {
        pthread_mutex_lock(&modules_lock);
        size_t clen = context.len;
        size_t paths_alloc = clen;
        char **paths = NULL;
        if (clen > 0) {
          paths = calloc(clen, sizeof(char *));
          if (!paths) {
            clen = 0;
            paths_alloc = 0;
          } else {
            for (size_t i = 0; i < clen; i++) {
              char lib_path[PATH_MAX];
              const char *module_name = context.modules[i].name ? context.modules[i].name : "";
              snprintf(lib_path, PATH_MAX, "/data/adb/modules/%s/zygisk/" ARCH_STR ".so", module_name);
              paths[i] = strdup(lib_path);
              if (!paths[i]) {
                clen = i;

                break;
              }
            }
          }
        }
        pthread_mutex_unlock(&modules_lock);

        ssize_t ret = write_size_t(client_fd, clen);
        if (ret != (ssize_t)sizeof(clen)) {
          LOGE("Failed to sent len in ReadModules: Expected %zu, got %zd\n", sizeof(clen), ret);

          goto read_modules_free;
        }

        for (size_t i = 0; i < clen; i++) {
          if (write_string(client_fd, paths[i]) == -1) {
            LOGE("Failed writing module path.");

            break;
          }
        }

        read_modules_free:
          if (paths) {
            for (size_t i = 0; i < paths_alloc; i++) free(paths[i]);
            free(paths);
          }

        break;
      }
      case RequestCompanionSocket: {
        size_t index = 0;
        ssize_t ret = read_size_t(client_fd, &index);
        if (ret != (ssize_t)sizeof(index)) {
          LOGE("Failed to read index in RequestCompanionSocket: Expected %zu, got %zd\n", sizeof(index), ret);
          write_uint8_t(client_fd, 0);

          break;
        }

        /* INFO: A live companion is handed off here. Spawning one runs constructors
                   and can take seconds, so that work leaves the accept thread. */
        pthread_mutex_lock(&modules_lock);
        if (index >= context.len || !context.modules[index].name) {
          pthread_mutex_unlock(&modules_lock);
          LOGE("Invalid module index: %zu", index);
          write_uint8_t(client_fd, 0);

          break;
        }

        struct Module *module = &context.modules[index];
        if (!module->spawning && module->companion >= 0 && check_unix_socket(module->companion, false)) {
          set_client_timeout(client_fd, 0);
          if (write_fd(module->companion, client_fd) == -1) {
            LOGE(" - Failed to send companion fd socket of module \"%s\"", module->name);
            write_uint8_t(client_fd, 0);
            close(module->companion);
            module->companion = -1;
          }

          pthread_mutex_unlock(&modules_lock);

          break;
        }

        if (!module->spawning && module->companion >= 0) {
          LOGE(" - Companion for module \"%s\" crashed", module->name);
          close(module->companion);
          module->companion = -1;
        }

        char *job_name = strdup(module->name);
        int libdup = fcntl(module->lib_fd, F_DUPFD_CLOEXEC, 0);
        unsigned int generation = zygote_generation;
        pthread_mutex_unlock(&modules_lock);

        if (!job_name || libdup < 0) {
          LOGE("Failed preparing companion spawn for index %zu", index);
          free(job_name);
          if (libdup >= 0) close(libdup);
          write_uint8_t(client_fd, 0);

          break;
        }

        struct companion_request *job = malloc(sizeof(*job));
        if (!job) {
          free(job_name);
          close(libdup);
          write_uint8_t(client_fd, 0);

          break;
        }

        job->client_fd = client_fd;
        job->name = job_name;
        job->lib_fd = libdup;
        job->generation = generation;

        pthread_mutex_lock(&modules_lock);
        companion_jobs++;
        pthread_mutex_unlock(&modules_lock);

        pthread_t thread;
        if (pthread_create(&thread, NULL, companion_request_thread, job) != 0) {
          LOGE("Failed creating companion request thread");
          pthread_mutex_lock(&modules_lock);
          if (companion_jobs > 0) companion_jobs--;
          pthread_cond_broadcast(&modules_cv);
          pthread_mutex_unlock(&modules_lock);
          free(job_name);
          close(libdup);
          free(job);
          write_uint8_t(client_fd, 0);

          break;
        }

        pthread_detach(thread);
        /* INFO: The worker owns client_fd and closes it. */
        client_fd = -1;

        break;
      }
      case GetModuleDir: {
        size_t index = 0;
        ssize_t ret = read_size_t(client_fd, &index);
        if (ret != (ssize_t)sizeof(index)) {
          LOGE("Failed to read index in GetModuleDir: Expected %zu, got %zd\n", sizeof(index), ret);
          /* INFO: read_fd wants one byte. No SCM_RIGHTS means failure, and it does not wait. */
          write_uint8_t(client_fd, 0);

          break;
        }

        pthread_mutex_lock(&modules_lock);
        if (index >= context.len || !context.modules[index].name) {
          pthread_mutex_unlock(&modules_lock);
          LOGE("Invalid module index: %zu", index);
          write_uint8_t(client_fd, 0);

          break;
        }

        char module_dir[PATH_MAX];
        snprintf(module_dir, PATH_MAX, "%s/%s", PATH_MODULES_DIR, context.modules[index].name);
        pthread_mutex_unlock(&modules_lock);

        int fd = open(module_dir, O_RDONLY);
        if (fd == -1) {
          LOGE("Failed opening module directory \"%s\": %s", module_dir, strerror(errno));
          write_uint8_t(client_fd, 0);

          break;
        }

        if (write_fd(client_fd, fd) == -1) {
          LOGE("Failed sending module directory \"%s\" fd: %s", module_dir, strerror(errno));

          close(fd);
          write_uint8_t(client_fd, 0);

          break;
        }

        close(fd);

        break;
      }
      case UpdateMountNamespace: {
        pid_t pid = 0;
        ssize_t ret = read_uint32_t(client_fd, (uint32_t *)&pid);
        if (ret != (ssize_t)sizeof(uint32_t)) {
          LOGE("Failed to read pid in UpdateMountNamespace: Expected %zu, got %zd\n", sizeof(uint32_t), ret);
          /* INFO: The client treats a target fd of 0 as failure, after reading our pid. */
          write_uint32_t(client_fd, (uint32_t)getpid());
          write_uint32_t(client_fd, 0);

          break;
        }

        uint8_t mns_state = 0;
        ret = read_uint8_t(client_fd, &mns_state);
        if (ret != (ssize_t)sizeof(mns_state)) {
          LOGE("Failed to read mns_state in UpdateMountNamespace: Expected %zu, got %zd\n", sizeof(mns_state), ret);
          write_uint32_t(client_fd, (uint32_t)getpid());
          write_uint32_t(client_fd, 0);

          break;
        }

        uint32_t our_pid = (uint32_t)getpid();
        ret = write_uint32_t(client_fd, our_pid);
        ASSURE_SIZE_WRITE("UpdateMountNamespace", "our_pid", ret, sizeof(our_pid), break);

        if ((enum MountNamespaceState)mns_state == Clean)
          save_mns_fd(pid, Mounted, impl);

        int ns_fd = save_mns_fd(pid, (enum MountNamespaceState)mns_state, impl);
        if (ns_fd == -1) {
          LOGE("Failed to save mount namespace fd for pid %d: %s", pid, strerror(errno));

          ret = write_uint32_t(client_fd, (uint32_t)0);
          ASSURE_SIZE_WRITE("UpdateMountNamespace", "ns_fd", ret, sizeof(ns_fd), break);

          break;
        }

        ret = write_uint32_t(client_fd, (uint32_t)ns_fd);
        ASSURE_SIZE_WRITE("UpdateMountNamespace", "ns_fd", ret, sizeof(ns_fd), break);

        break;
      }
      case RemoveModule: {
        size_t index = 0;
        ssize_t ret = read_size_t(client_fd, &index);
        if (ret != (ssize_t)sizeof(index)) {
          LOGE("Failed to read index in RemoveModule: Expected %zu, got %zd\n", sizeof(index), ret);
          write_uint8_t(client_fd, 0);

          break;
        }

        pthread_mutex_lock(&modules_lock);
        if (index >= context.len || !context.modules[index].name) {
          pthread_mutex_unlock(&modules_lock);
          LOGE("Invalid module index: %zu", index);
          write_uint8_t(client_fd, 0);

          break;
        }

        struct Module *module = &context.modules[index];
        char *gone = strdup(module->name);
        if (module->companion >= 0) {
          close(module->companion);
          module->companion = -1;
        }

        free(module->name);
        module->name = NULL;

        if (module->lib_fd >= 0) {
          close(module->lib_fd);
          module->lib_fd = -1;
        }

        memmove(&context.modules[index], &context.modules[index + 1], (context.len - index - 1) * sizeof(struct Module));
        context.len--;
        pthread_cond_broadcast(&modules_cv);
        pthread_mutex_unlock(&modules_lock);

        if (gone) {
          publish_module_unloaded(gone);
          free(gone);
        }

        ret = write_uint8_t(client_fd, 1);
        ASSURE_SIZE_WRITE("RemoveModule", "response", ret, sizeof(uint8_t), break);

        break;
      }
    }

    if (client_fd >= 0) close(client_fd);
  }

  pthread_mutex_lock(&modules_lock);
  while (companion_jobs > 0) pthread_cond_wait(&modules_cv, &modules_lock);
  pthread_mutex_unlock(&modules_lock);

  live_context = NULL;

  close(socket_fd);
  free_modules(&context);
  root_impl_cleanup();
}
