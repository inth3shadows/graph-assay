# code-review-graph fixtures

Minimal repros of code-review-graph bugs filed upstream on tirth8205/code-review-graph (#298). Each is the
upstream issue's repro, with an `expect.json` naming the edges it pins. They stay out of
`fixtures/oracle-candidates/`, codegraph's regression set and the input of the canonical replay.

    node fixtures/replay.mts --subject code-review-graph --root fixtures/crg-candidates default

`default` is the pinned build (TECHNICAL.md, code-review-graph). To replay another release, give its venv's
`bin/code-review-graph`; the venv must be made from `/usr/bin/python3.12` for the Docker sandbox to run it.

| fixture | what it pins | upstream |
|---|---|---|
| `crg1-php-unimported-receiver` | `app(A::class)->execute(1)` in `App\Http` names `App\Http\A`, which the file does not import; neither the imported `B::execute` nor `App\Actions\A::execute` is the call. | tirth8205/code-review-graph#1290 |
| `crg2-go-embedded-stdlib-method` | `s.Lock()` on a struct that embeds `sync.Mutex` is `(*sync.Mutex).Lock`, not the repo's `Locker.Lock` in an imported package. | tirth8205/code-review-graph#1292 |
| `crg3-go-imported-package-method` | `req.Header.Set(...)` is `http.Header.Set`, not `web.Context.Set` in an imported package. | tirth8205/code-review-graph#1294 |
| `crg4-py-dotted-annotation` | A parameter annotated `asyncio.Task` or `pkg.shapes.Task` is not the `Task` class in the caller's own file. | tirth8205/code-review-graph#1296 |
| `crg5-py-method-written-twice` | A method defined twice in one class body: Python keeps the later definition, so its return annotation types the result. | tirth8205/code-review-graph#1297 |

Verdicts per release are added after code-review-graph's notice period ends on 2026-12-21. Until then, the
maintainers see graph-assay's results first.

tirth8205/code-review-graph#1295 has no fixture: it is about one of that repository's tests, which does not
compile, and the tool's graph is the same for every spelling of the code.
