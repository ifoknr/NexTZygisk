#ifndef MONITOR_H
#define MONITOR_H

#include <stdbool.h>

void init_monitor();

bool trace_zygote(int pid, bool is_tango);

enum rezygiskd_command {
  START = 1,
  STOP = 2,
  EXIT = 3,

  /* sent from daemon */
  ZYGOTE64_INJECTED = 4,
  ZYGOTE32_INJECTED = 5,
  DAEMON64_SET_INFO = 6,
  DAEMON32_SET_INFO = 7,
  DAEMON64_SET_ERROR_INFO = 8,
  DAEMON32_SET_ERROR_INFO = 9,
  /* INFO: Must match zygiskd/src/constants.h (64-bit is the even value). */
  DAEMON64_MODULE_UNLOADED = 10,
  DAEMON32_MODULE_UNLOADED = 11,
  DAEMON64_SET_STATS = 12,
  DAEMON32_SET_STATS = 13
};

int send_control_command(enum rezygiskd_command cmd);

#endif /* MONITOR_H */