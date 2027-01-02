# Answer track: preregistered question sample of the next held-out corpus

Written 2026-12-24 (#224), before the second random value of #108 picks the held-out repositories. The corpus will hold
26 Python and 26 Go repositories. The first preregistration (`PREREGISTRATION.md`) stays as it is and covers corpus v4 only.
The held-out repositories have no oracle output yet, so what is fixed here is the procedure: the sampler as code, with its
hash, and how the replies are read.

Two things are added later, each as an entry under Deviations and additions, merged by the date given:

- **Before the second random value:** the commit the draw runs from.
- **Before any question about a held-out repository is asked:** the complete list of declining texts (below), and the rule that
  makes an answer result canonical (#334).

## What is asked

For every sampled function F, "who calls F" and "what does F call", with the commands, the defaults and the choice among
several candidates of the first preregistration: `answers/ask.ts` and `answers/index.ts`, unchanged. If a tool version used for this
corpus no longer takes a command, the replacement is an entry below, merged before any held-out question is asked.

## The sample

`answers/sample-v5.ts`, per repository, so that a large one cannot fill the sample. It reads the corpus file, the SCIP index and
the repository's files. It never reads a tool's graph or answer.

**F** is an oracle function or method definition (SCIP symbol ending in `).`, not a local) in one of the repository's files, not in
a test file (SPEC §9, `lib/test-path.ts`) and not in a path the corpus row excludes. A constructor counts as its class (SPEC §4), so it is never F.
Callers and callees are those of the function-pair track (SPEC §3) with the caller rule of SPEC v10.0. F is where its first definition is.

**Called group.** F has an oracle caller that is neither F itself nor in a test file. Up to 2 functions for each number of oracle callers
other than F, tests included: 1, 2-5, 6-20, more than 20.

**"Nobody" group.** Up to 2 functions that have no oracle caller, and of which none of these holds:

- The index has a reference to F, called or not. F is decorated. The index relates F to another definition (an override, an interface's
  method), in either direction.
- Python: its name starts with `__`. Go: it is named `main` or `init`.
- **Python:** its name is written anywhere in the repository's Python files but at its definition. An import, a string, a comment behind code or a second
  definition is enough. The oracle binds a name that can come from two modules to one of them (SPEC §4, Overloads), so no use of
  the name can be trusted to mean something else.
- **Go:** its name is written somewhere in the repository's Go files where the oracle has no reference to another symbol, or where a
  local of that name is called. The name position of another `func` does not count. For a method, a reference to anything but a function
  or method defined in the repository is enough: the index relates no method to a generic interface, and writes a dependency's
  interface method as it writes a concrete one. An interface member or a field of that name is a definition, not a reference, so it
  is enough too.
- Its name is written in any other text file of the repository (a template, Cython, C, a configuration file), except
  documentation: `.md`, `.markdown`, `.rst`, `.adoc`, `.txt`, and files named exactly LICENSE, LICENCE, COPYING, NOTICE, AUTHORS,
  README, CHANGELOG or CHANGES, in either case. A file with a NUL byte counts as binary, not as text, so a file in UTF-16 does too.

Lines that hold only a comment do not count, except Go's `//go:` and `//export`. A line inside a string is no comment, whatever it starts
with. In Go only `//` lines are left out, not `/* */` blocks. On a line with a backslash or a `%`, each word
behind it counts for every name it ends with, because an escape or a format may take its first letters: `"\nlone()"` and `"%-5slone()"`
hold `lone`. In Go this leaves out words the oracle has a reference for: they are code. The repository's files are the regular files that
git tracks or the index holds; links, to a file or a directory, are not followed.

A *shared name* (Go only) is called somewhere in the repository, as another symbol; a conversion to a type is no call. An *own name*
is not. Shared names are drawn first, because only there does a tool have something to confuse; own names fill the rest of the 2 places.

**Draw.** In each stratum the functions are sorted by symbol and shuffled (Fisher-Yates, mulberry32). The seed is the first four bytes, big-endian,
of sha256 of `224|<repository>|<stratum>`, where the stratum is `1`, `2-5`, `6-20`, `>20`, `nobody-shared` or `nobody-own`. No
stratum of the called group is filled from another. The sample records every population, empty ones too.

**Command:** `node answers/sample-v5.ts <corpus file> heldout <run>/scip <run>/work <sample.json>`, over the run whose results are published.
The sample stores each function's callers and callees. The scorer refuses oracle pairs that differ from them. If a later change to the
oracle causes that, the answers are scored with the `oracle/` of the commit named below, and an entry says so.

## How a reply to "who calls F" is read

The first that fits. Rows are read as `answers/score.ts` reads them, from the reply and the tool's snapshot.

1. **Failed:** no response, an error, an answer about another definition, or a reported total above 0 with no row that could be read.
   The last kind is also counted apart.
2. **Names a caller:** at least one row that SPEC §3 does not set aside as guessed, guessed by name or not a call. A row that maps to no
   definition counts here, because it still claims a caller.
3. **Guess only:** rows, all of them set aside for those reasons.
4. **Declined:** no rows, and the reply says that the lookup was not done.
5. **Target not shown:** no rows, and the reply does not show which definition it is about.
6. **Nobody:** no rows, about F.

Declining texts known today: code-review-graph's "is a common builtin" with "skipped to avoid noise". Its notes "callers can be missing here" and
"skipped N same-named test symbol(s)" follow a lookup that was done, so they are not declining. The list is completed from a dev run of the
tool versions this corpus is measured with. After that entry nothing is added, and no text named here ever changes its class.

Every function of the called group has a caller outside test files, so a default that leaves out test code does not by itself turn a right
answer into "nobody". It still can where a tool takes more files for tests than SPEC §9 does: codebase-memory-mcp 0.12.1 also leaves out
callers in a file such as `testing.py`. That reply counts as outcome 6, because each tool is asked with its defaults (SPEC §3).

## Measures

- **Precision and recall** of the called group, exactly as SPEC §3 defines them, in both directions.
- **False "nobody" rate:** in the called group, outcome 6 among the answered questions (outcomes 2, 3 and 6).
- **Right "nobody" rate:** in the "nobody" group, outcome 6 among all its questions.
- **Invented caller rate:** in the "nobody" group, outcome 2 among its answered questions.

Each rate is given per language and over all questions, with its number of questions, the answered share and the number of guess-only
replies beside it. A rate with no question to divide by is left blank. All six outcomes are shown as counts for both groups, with shared and own
names apart. "What does F call" is asked for the "nobody" group too, but not scored. A tool that failed to index a sampled
repository has no score, as SPEC §3 says. None of these is a rank.

The wording is "no caller the compiler oracle resolves inside the repository", never "dead code".

## Known limits

- A call from outside the repository, or by a name built at run time, is invisible. A Go method that only a dependency calls, through an
  interface, counts as called by nobody in the repository.
- The "nobody" group holds an unusual kind of function, and few in Python: about 24 expected there and 35 in Go. Its rates describe those
  functions, and only large differences mean anything.
- What a tool takes for test code can be wider than SPEC §9 (above). On click, 7 of the 269 functions of the called group have non-test
  callers only in `testing.py`.
- A name in a docstring or in a comment behind code leaves F out. That costs functions, not truth.

## Checked on dev before the freeze

From the recorded dev run on corpus v4 (requests, click, mux), 26 functions: 21 called, 5 called by nobody. The populations of the
"nobody" group are 12, 1 and 5. A text search finds no other use of 17 of those 18 names; the last, `SkipClean` in mux,
is also a method of `Router`, and each of its calls is on a `Router`.

## Deviations and additions

- **2026-12-25, the commit the draw runs from (#224).** Replaced by the entry of 2026-12-28, "another commit for the draw".
  `88f6345a10eac0b0d2ea42dc227fd99065483f31` on `main`. The sample is drawn with
  the command above from a clean checkout of that commit, whatever `main` holds by then. The corpus file did not exist yet at that commit;
  it is passed by path. The commit fixes everything the sampler imports, above all `oracle/`, `lib/` and the reader of the
  corpus file. Its `answers/score.ts` already scores this sample by the caller rule of SPEC v10.
  - **What the run fixes:** the tool versions, the compiler indexes and the repositories' files are those of the run whose results are
    published. The draw runs inside that run's image, which fixes Node, git and `scip`, the program that decodes the indexes. That is
    `scip` v0.10.0, with the checksum in this commit's `pins.env`.
  - **Reserves:** the sampler reads the rows marked `heldout` and knows no reserves. If reserves took the place of rows in the run (SPEC §8),
    the file passed to the draw, the capture and the scorer is the registered corpus file under its own name, with each replaced row taken
    out, each reserve that was used marked `heldout`, and nothing else changed. The sha256 of both files is recorded with the sample. The
    draw is per repository, so a replacement changes nothing about another repository's questions but their numbers.
  - **Checked:** a clean checkout of the commit, also inside a reproduction image, draws the 26 dev functions described above again.
  - **Other code:** until the second random value of #108, only another entry here that gives the reason replaces the commit. After that
    value, other code is a departure from this file, allowed only where the named commit cannot run or ends with an error. An entry merged
    before the new draw quotes the error, changes only what removes it, and gives the sha256 of any sample already drawn.

- **2026-12-25, which returned definitions are unaligned (#262, SPEC v11.0).** The scorer judges a returned definition by the function-pair
  rule of the SPEC in force, and v11.0 adds a Python case where the oracle has no answer against a pair: a call that names a class the
  index does not define (SPEC §5, `ok-undefined-class`). Such a definition is unaligned
  where it was wrong. The oracle's own pairs do not change, so the draw, its commit above and the truth sets stay as they are. No
  sample had been drawn when this was written.

- **2026-12-28, another commit for the draw (SPEC v12.0, #412).** Replaced by the entry of 2027-01-01.
  `5c4d7bcefb3ec511a9b9d3fd83446dc60da63af2` on `main` replaces the commit named on 2026-12-25. Everything else that entry says
  holds for the new commit.
  - **Reason:** at the old commit the oracle takes any symbol with the text `local ` in it for a local variable: every symbol of a package
    whose name or version ends in "local", and those of a file or folder such as `local tools.py`. The sampler then finds no function there
    and asks nothing about it, without a warning. On the small package of `oracle/test/py-package-local`, the old commit finds 0 functions
    to draw from and the new one 6, as many as both find when the package has another name.
  - **What else differs in the code that the sampler imports:** the scorer's rule `ok-undefined-class` (SPEC v11.0, the entry above), which
    leaves the oracle's own pairs as they are; the reader of the corpus file, which now refuses an unknown split and a repository listed
    twice, and gives a held-out draw the same rows; a fifth tool in the list of checkouts, where the reference's still comes first; git
    calls, which start no hook or file monitor of the checkout; and how a directory is removed, which the sampler does not use.
    `answers/sample-v5.ts` is unchanged, and `pins.env` names the same `scip` with the same checksum.
  - **Checked:** a clean checkout of the new commit draws the 26 dev functions described above again, byte for byte the sample that the old
    commit draws, also inside a reproduction image.
  - No sample had been drawn when this was written, and the second random value of #108 was not fixed yet.

- **2027-01-01, another commit for the draw (SPEC v16.0, #414).** `1d6ac79b62e2a7fc3362a79bc718b81f46c88c39` on `main` replaces the
  commit named on 2026-12-28. Everything else that the entry of 2026-12-25 says holds for the new commit.
  - **Reason:** at the old commit the oracle does not read a Go call with type arguments, `Conv[int](1)`, as a call (rule
    `go-type-arguments`). So a function can stand in the wrong group, and its list of callers or callees can miss some.
  - **Measured** on the held-out repositories of corpus v4, whose results are published, with their recorded indexes: both commits draw 56
    functions, and 46 are the same, with the same callers and callees. The other 10 are in echo (5), resty (1) and urfave-cli (4), the
    three Go repositories. All of it comes from that rule: with it switched off, and also with the commit before #434, the sample is byte
    for byte the old commit's.
  - **What else differs in the code that the sampler imports:** the SPEC versions 13 to 15 and the other rules of v16.0. They change what is
    read from a tool's store, Rust, which folders an indexer may read, how the sandbox starts a program, and how links are counted at call
    sites. None of them moved a function in the two draws here. `answers/sample-v5.ts` and `pins.env` are unchanged.
  - **Judging:** two rules of v16.0 reach the function pairs: the one above, and `skip-conversion`, which takes every form of a Go conversion
    out of them and moves no function in the two draws here. The sampler and `answers/score.ts` both apply them to this sample, so the
    sample's callers and the scorer's are the same under v16.0. If a later SPEC changes that, "The sample" above holds: the answers are
    scored with the `oracle/` of this commit. Both rules are off only for a sample drawn by `answers/sample.ts`, corpus v4's.
  - **Checked:** a clean copy of the new commit draws the 26 dev functions described above again, byte for byte the sample that the old commit
    draws. It was not drawn inside a reproduction image this time.
  - No sample had been drawn when this was written, and the second random value of #108 was not fixed yet.

## Frozen files (sha256)

`answers/sample-v5-test.ts` checks each line below against the file. The code these files import keeps changing on `main`; the commit
named above pins it for the draw.

4a93771518c2b03c9d2afab43c8fde24580dc1816d5105a1a29d7e5587627bc8  answers/sample-v5.ts
9146c1668d10df20c6b3547ee5bfedb0a4e198889b2f1fb85a561cc842d68e96  answers/ask.ts
553ba21a6d367a326997363ae215655f3368154c9ffc086088aa272e7c59fe48  answers/index.ts
