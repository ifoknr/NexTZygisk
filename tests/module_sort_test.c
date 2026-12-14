#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "module_names.h"

static int failed = 0;

static void expect(int cond, const char *msg) {
  if (cond) return;

  fprintf(stderr, "FAIL: %s\n", msg);
  failed++;
}

static int cmp_names(const void *a, const void *b) {
  const char *const *sa = a;
  const char *const *sb = b;

  return module_name_cmp_str(*sa, *sb);
}

int main(void) {
  expect(module_name_cmp_str("a", "b") < 0, "a before b");
  expect(module_name_cmp_str("b", "a") > 0, "b after a");
  expect(module_name_cmp_str("same", "same") == 0, "equal names");
  expect(module_name_cmp_str(NULL, "a") < 0, "NULL sorts first");
  expect(module_name_cmp_str("a", NULL) > 0, "a name sorts after NULL");
  expect(module_name_cmp_str(NULL, NULL) == 0, "two NULLs compare equal");

  const char *names[] = { "zygisk_lsposed", "shamiko", "app_process", "nohello", "shamiko" };
  const char *second[] = { "nohello", "app_process", "shamiko", "shamiko", "zygisk_lsposed" };

  qsort(names, 5, sizeof(names[0]), cmp_names);
  qsort(second, 5, sizeof(second[0]), cmp_names);

  for (int i = 0; i < 5; i++) {
    if (strcmp(names[i], second[i]) != 0) {
      fprintf(stderr, "FAIL: order differs at %d (%s vs %s)\n", i, names[i], second[i]);
      failed++;
    }
  }

  expect(strcmp(names[0], "app_process") == 0, "first name");
  expect(strcmp(names[1], "nohello") == 0, "second name");
  expect(strcmp(names[2], "shamiko") == 0, "third name");
  expect(strcmp(names[4], "zygisk_lsposed") == 0, "last name");

  if (failed) {
    fprintf(stderr, "%d module sort checks failed\n", failed);

    return 1;
  }

  printf("module sort checks ok\n");

  return 0;
}
