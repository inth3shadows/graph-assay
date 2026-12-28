# codebase-memory-mcp fixtures

Minimal repros of codebase-memory-mcp defects; `cbm1` and `cbm2` were found while building its adapter. They stay out of
`fixtures/oracle-candidates/`, codegraph's regression set and the input of the canonical replay.

    node fixtures/replay.mts --subject codebase-memory-mcp --root fixtures/cbm-candidates default

| fixture | defect | 0.12.1 | upstream |
|---|---|---|---|
| `cbm1-js-ts-same-stem` | `client.js` and `client.ts` in one directory get the same qualified names (the extension is dropped), so `send`, defined in both, becomes one node (`client.js`'s) and `client.ts`'s `send -> encode` call is recorded on it. `client.py` next to `client.ts` collides the same way. (Before #47 the graph-assay adapter also dropped the rest of `client.ts`: cbm writes that file with no Module node.) | BROKEN | unfiled |
| `cbm2-py-nested-call-lifted` | A nested function (`version_option.callback`) is not a node, and a call inside it is recorded on the enclosing module. | BROKEN | unfiled |
| `cbm3-py-src-layout-reexport` | Under `src/`, a call to a function that the package re-exports links to a method of the same name in another file of the package. Found after 0.12.1, so not replayed there. | - | DeusData/codebase-memory-mcp#3549 |
| `cbm4-local-name-call` | A call on a parameter or a local variable links to a function of the same name: an imported one in Python and TypeScript, one in the same file in Go. Found after 0.12.1, so not replayed there. | - | DeusData/codebase-memory-mcp#3694 |
| `cbm5-java-inherited-overload` | A Java call that only an inherited overload fits links to the subclass's method. Found after 0.12.1, so not replayed there. | - | DeusData/codebase-memory-mcp#3695 |

`cbm1` and `cbm2` are not filed yet: the maintainers see graph-assay's results first.
