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
| `crg6-py-builtin-type-receiver` | A receiver annotated with the built-in `type[Pool]` is the class `Pool`, as `typing.Type[Pool]` is, so `cls.create()` is `Pool.create`; a second class with a `create` classmethod keeps a build that links the only method of that name from passing (one that links every same-named method still has the right edge). | tirth8205/code-review-graph#1302 |
| `crg7-py-union-none-receiver` | A parameter annotated `Union[Pool, None]` is a `Pool` when it is not `None`, as `Optional[Pool]` is. The `Pool \| Other` case is in the repro but not pinned: the issue accepts links to both methods or no link. | tirth8205/code-review-graph#1303 |
| `crg8-php-app-make-not-container` | `App::make(...)` where `App` is the repo's own class, not Laravel's facade: its `make` returns a `Report`, so the call is not `A::execute`. | tirth8205/code-review-graph#1304 |
| `crg9-go-bare-call-imported-package` | A bare Go call, `module(...)` in `stdlib.Use`, is the function in its own package, not the one of that name in the imported root package. The case was added to the issue on 2026-12-24. | tirth8205/code-review-graph#1259 |
| `crg10-py-bare-call-own-method` | In Python, a bare call inside a method is never the class's own method: `ip_address(...)` in `Peer.ip_address` is the imported function, and `sorted(...)` in `Report.sorted` the builtin. | tirth8205/code-review-graph#1333 |
| `crg11-py-ts-local-name-call` | In Python and TypeScript, a call on a parameter or a local variable is not the imported function of that name. | tirth8205/code-review-graph#1355 |
| `crg12-java-inherited-overload` | `d.text()` with no argument fits only the `text()` that `Doc` inherits from `Base`, not `Doc`'s own `text(String)`. | tirth8205/code-review-graph#1356 |

Verdicts per release are added after code-review-graph's notice period ends on 2026-12-21. Until then, the
maintainers see graph-assay's results first.

tirth8205/code-review-graph#1295 has no fixture: it is about one of that repository's tests, which does not
compile, and the tool's graph is the same for every spelling of the code.
