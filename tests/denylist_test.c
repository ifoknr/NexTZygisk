#include <stdio.h>
#include <stdlib.h>

#include "denylist_match.h"

static int failed = 0;

static void expect(int cond, const char *msg) {
  if (cond) return;

  fprintf(stderr, "FAIL: %s\n", msg);
  failed++;
}

int main(void) {
  expect(sqlite_like("abc%", "abc"), "prefix percent matches the stem");
  expect(sqlite_like("abc%", "abcd"), "prefix percent matches a longer string");
  expect(!sqlite_like("abc%", "ab"), "prefix percent rejects a shorter string");
  expect(sqlite_like("a_c%", "abc"), "underscore matches one character");
  expect(!sqlite_like("a_c%", "abxc"), "underscore does not swallow an extra character before c");
  expect(!sqlite_like("a_c%", "ac"), "underscore needs a character");
  expect(sqlite_like("AbC%", "aBcXYZ"), "ASCII case is ignored");
  expect(!sqlite_like("AbC%", "ab"), "case folding does not change length rules");
  expect(sqlite_like("100%%", "100"), "a doubled percent still matches the stem");
  expect(sqlite_like("100%%", "100xyz"), "a doubled percent matches any tail");
  expect(!sqlite_like("100%%", "10"), "a doubled percent does not drop a required character");
  expect(sqlite_like("%", ""), "a lone percent matches empty");
  expect(sqlite_like("%", "anything"), "a lone percent matches any string");
  expect(!sqlite_like("_%", ""), "underscore does not match empty");

  expect(denylist_entry_matches("com.foo", "com.foo"), "literal entry matches itself");
  expect(denylist_entry_matches("com.foo", "com.foobar"), "literal entry is a prefix");
  expect(denylist_entry_matches("com.foo", "Com.Foo.bar"), "literal prefix is case-insensitive");
  expect(!denylist_entry_matches("com.foo.bar", "com.foo"), "a longer entry is not a prefix of a shorter name");
  expect(!denylist_entry_matches("com.bar", "com.foo"), "a different entry does not match");
  expect(denylist_entry_matches("a_b", "axb"), "underscore inside an entry stays a wildcard");
  expect(denylist_entry_matches("a_b", "axb.extra"), "wildcard entry still gets the trailing percent");
  expect(!denylist_entry_matches("a_b", "ab"), "underscore still consumes one character");
  expect(denylist_entry_matches("foo%bar", "fooXXXbar"), "percent inside an entry stays a wildcard");
  expect(denylist_entry_matches("foo%bar", "fooXXXbar.tail"), "an entry that already has percent still matches a longer name");
  expect(!denylist_entry_matches("foo%bar", "fooXXX"), "percent inside an entry does not drop the required tail");
  expect(denylist_entry_matches("", "anything"), "an empty entry plus the trailing percent matches everything");
  expect(denylist_entry_matches("%", "zzz"), "an entry that is only percent matches everything");

  if (failed) {
    fprintf(stderr, "%d denylist checks failed\n", failed);

    return 1;
  }

  printf("denylist checks ok\n");

  return 0;
}
