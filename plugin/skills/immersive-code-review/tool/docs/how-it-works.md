# How cluster-changes works, in plain words

The utility takes a PR and splits its changes into **steps**: groups of edits that cannot be understood without each
other. Each step can be reviewed on its own, like a small PR. The algorithm comes from the Microsoft Research paper
ClusterChanges (2015). No LLM takes part: the same PR always gives the same result.

## 1. From the diff to regions

1. The utility finds the common point of the PR branch and the target branch (`merge-base`) and takes a `git diff`
   without context lines. Each run of consecutive changed lines is a **hunk**.
2. Both versions of the code are checked out into temporary folders (`git worktree`) so that a compiler can parse them.
3. Hunks are cut into **regions** at method and class boundaries. A hunk that touches the end of method `Foo` and the
   start of `Bar` becomes two regions. Steps are built from regions.

## 2. What the utility knows about a region

The compiler (Roslyn for C#, the TypeScript Compiler API for Angular) answers three questions:

| Question | Example |
|---|---|
| Which method does the region lie in? | `OrderService.Place` |
| Which **definitions** does it change: a class, method, field, local variable? | changes the signature of `Place` |
| Which **uses** does it contain? Only symbols defined in the changed files count | calls `service.Place(...)` |

Editing a method body counts as changing that method's definition; editing inside a class counts as changing the class.

## 3. The three linking rules

Two regions are linked when:

1. **Same method.** Both lie in the same method.
2. **Definition → use (def-use).** One changes a definition, the other changes a use of it.
   Example: `OrderService.cs` changes the signature of `Place`, and `OrdersController.cs` changes a call to `Place`.
3. **Shared use (use-use).** Both newly use the same symbol, which is defined in a changed file but did not change
   itself. Example: two methods gain a call to `Clock.Now()`.

Links are **transitive**: if A is linked to B and B to C, then A, B and C form one step. Every region lands in exactly
one step.

**Trivial steps** are everything inside one method, or a single region outside methods (an import, a field, a comment).
Files without code (`.json`, `.html`, `.csproj`, SQL) become separate `non-code` steps.

## 4. Link strength (our extension)

A link always stays in its step, as the paper requires, but it is marked:

- `strong`: a real dependency in code (a call, a field read, inheritance);
- `weak`: the link rests only on an `import`/`using` line or on an edit that changed nothing but comments.
  It means "same context" rather than "depends on".

## 5. Layers inside a step (our extension)

A large step reads top to bottom, from suppliers to consumers:

- a def-use link has a direction: **who defines → who uses**;
- **layer 0** holds files that take nothing from the step's other changes: models, contracts, new modules;
- **layer N** holds files that use only what the layers above already provide;
- files that use each other form one block.

Each file in a layer has `dependsOn`: which files it depends on and through which symbols.

Example (an Angular checkout feature in one step, tests excluded):

```
Layer 0: models/cart-item.ts, models/discount.ts, shared/price-format.ts, checkout-paths.ts …
Layer 1: cart.service.ts (uses CartItem), discount.pipe.ts, price-summary.ts …
Layer 2: checkout.resolver.ts, cart-view.component.ts, delivery-slots.service.ts
Layer 3: checkout-step.base.ts, shipping-form.component.ts, payment-form.component.ts
Layer 4: checkout.component.ts, order-confirmation.component.ts
Layer 5: app.routes.ts, where everything is wired up
```

## 6. Tests: `--exclude-tests`

With this flag, test files (`*Tests.cs`, `tests/` folders, `*.Tests/`, `*.spec.ts`, `*.test.ts`, `__tests__/`) are
dropped **before the analysis**. They become no steps and take no part in links, so they cannot glue production code
together. The report lists them in `excluded`, marked `test: …`.

## 7. What the utility does not link

- C# with TypeScript: a backend DTO and a frontend interface land in different steps.
- An interface with its implementation, and a method with its override.
- Files without symbols: configuration, HTML templates, migrations, SQL.

These links, and the explanations (why a step exists and what it changes), are the LLM's job on top of the utility's
output.

## 8. Where to look in the JSON

```jsonc
"steps": [{
  "id": 1, "kind": "non-trivial",
  "hunks":     [{ "id": "r1", "file": "…", "newRange": { "start": 12, "count": 1 } }],   // the step's regions
  "relations": [{ "rule": "def-use", "symbol": "M:…Place(…)", "definedIn": ["r9"], "usedIn": ["r1"],
                  "strength": "strong" }],                                              // why they are together
  "layers": [                                                                           // reading order
    { "layer": 0, "units": [{ "files": ["OrderService.cs"], "hunks": ["r9"], "dependsOn": [] }] },
    { "layer": 1, "units": [{ "files": ["OrdersController.cs"], "hunks": ["r1"],
        "dependsOn": [{ "file": "OrderService.cs", "symbols": ["M:…Place(…)"], "strength": "strong" }] }] }
  ]
}]
```

The full list of options and the format are in the [README](../README.md).
