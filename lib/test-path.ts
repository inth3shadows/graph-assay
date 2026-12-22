// SPEC §9 (v9.4, #108): which files are test code. By path alone and by exact patterns, so the split is the same for
// every subject and a library's own testing helpers (`falcon/testing/`, `click/testing.py`) stay library code.

/** Directory names that hold tests, as a whole path segment. */
const TEST_DIRS = new Set(['test', 'tests']);
/** Go's `_test.go`; pytest's `test_*.py`, `*_test.py` and `conftest.py`. */
const TEST_FILE = /^(?:.*_test\.go|test_.*\.py|.*_test\.py|conftest\.py)$/;

/** Whether a repository-relative path (`/` separators) is test code. */
export function isTestFile(file: string): boolean {
  const parts = file.split('/'); const base = parts.pop() as string;
  return parts.some((d) => TEST_DIRS.has(d)) || TEST_FILE.test(base);
}
