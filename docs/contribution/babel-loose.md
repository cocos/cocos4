# Babel loose mode: code conventions

The engine is compiled by [`@cocos/ccbuild`](https://github.com/cocos/cocos-ccbuild), whose
`buildEngine()` **forces** `babel`'s `loose` mode:

```js
// @cocos/ccbuild/modules/build-engine/lib/index.js
options.loose = true; // force using true
```

`loose` keeps the bundles small, but it deliberately trades away some ES semantics. A few
of those differences are **silent** (wrong value instead of an exception), and the unit
tests cannot catch them because Jest compiles the sources with `targets: node: 'current'`,
i.e. without the class/spread transforms. Only the shipped bundle is affected.

This page lists the patterns to avoid, and the patterns that are safe.

## Rules

### 1. Do not read or write an inherited accessor through `super`

`super.prop` / `super.prop = value` in `loose` mode compile to:

| source | compiled (loose) | result |
|---|---|---|
| `super.prop` | `Base.prototype.prop` | getter runs with the **prototype** as `this` → `undefined` / `NaN` |
| `super.prop = v` | `this.prop = v` | re-enters the overriding setter → infinite recursion (`RangeError`) |
| `copied = super.prop` (field initializer) | `this.copied = Base.prototype.prop` | same wrong `this`; field initializers are not exempt |
| `static copied = super.prop` | `Derived.copied = Base.prop` | the static getter runs with `Base` as `this` |

```ts
// ✗ bad
class Line extends ModelRenderer {
    get sharedMaterials (): (Material | null)[] {
        return super.sharedMaterials;
    }
    set sharedMaterials (val) {
        super.sharedMaterials = val;
    }
}

// ✓ good
class Line extends ModelRenderer {
    get sharedMaterials (): (Material | null)[] {
        return Reflect.get(ModelRenderer.prototype, 'sharedMaterials', this);
    }
    set sharedMaterials (val) {
        Reflect.set(ModelRenderer.prototype, 'sharedMaterials', val, this);
    }
}
```

`Reflect.get/Reflect.set` preserve the receiver. If the `extends` clause calls a factory or
looks up a base class dynamically, save its result once and use that binding for both `extends`
and the `Reflect` call.

The same rule applies inside class field initializers (instance and `static`), and to
`super['prop']` or `super[0]` with a literal key. For a static member, use
`Reflect.get(Base, 'prop', this)`. `super.getter()` is covered because the base getter runs
with the prototype as `this` before its result is called.

The checker does not inspect whether the getter body actually uses `this`, so reading an
inherited accessor is reported even when the getter is a constant (e.g. `get version () {
return 1; }`). That is deliberate conservatism: such a read is safe today but breaks the
moment the getter starts using instance state.

An implemented class accessor is an error, including a concrete getter, setter or
auto-accessor in an abstract class. Type-only declarations such as `.d.ts`, `declare class`,
ambient namespaces, interfaces and abstract accessor signatures receive a warning. Verify
the runtime base's behavior in those cases.

A `super.prop` write also reports an error when the current class implements a same-named
setter on that side of the class. The loose assignment targets `this`, so it calls that
setter even if the base has a plain data property. A write inside the setter itself repeats
the call until it throws `RangeError`.

### 2. Preserve iteration when spreading into an array literal

`[...x]` compiles to `[].concat(x)`. A `Set`, map, iterator, typed array or string is kept
as a single element. A plain `Array` subclass spreads correctly. `concat` ignores a custom
`Symbol.iterator` and honors `Symbol.isConcatSpreadable = false`, so either customization can
change the result. Use `Array.from(x)` when iteration is required.

The concat opt-out can be declared as a class field or assigned directly to the prototype,
for example `Tags.prototype[Symbol.isConcatSpreadable] = false` before spreading a `Tags` value.

```ts
// ✗ bad: `[set]` instead of the set's items
const items = [...someSet];

// ✓ good
const items = Array.from(someSet);
```

### 3. Preserve call receivers and spread arguments

`f(...x)` compiles to `f.apply(_, x)` **only when the spread is the only argument**. That
form reads indexed elements from an object with a `length` (typed arrays, `arguments`). It
skips custom array iterators. A `Set`/`Map`/
generator silently becomes **zero arguments** (`Math.max(...set)` is `-Infinity`), and a
primitive string has a `length` but is not an object, so `f(...someString)` throws a
`TypeError` (`CreateListFromArrayLike called on non-object`).

With leading or trailing arguments Babel builds a real array instead:

```js
f(0, ...x)   // → f.apply(_, [0].concat(x))
f(...x, 1)   // → f.apply(_, x.concat([1]))
```

`concat` keeps a typed array as one argument when it follows another argument
(`Math.max(0, ...u8)` is `NaN`). As the first argument it can cause a `TypeError` because
`Uint8Array` has no `concat` method. A normal call with the implicit `arguments` identifier
works because Babel turns it into an array or passes it directly to `apply`.

`super` calls are a third case: Babel always prepends `this`, even when the spread is the
only argument.

```js
super.f(...x)   // → f.call.apply(f, [this].concat(x))
super(...x)     // → Base.call.apply(Base, [this].concat(x)) || this
```

`super.f(...u8)` and `super(...u8)` use the same `concat` path as a call with other
arguments. Convert the typed array first.

The engine's TypeScript plugin sets `skipBuiltinTransformers: true`, so Babel receives
TypeScript wrappers. Calls such as `super.f!()` and `(super.f as T)(...xs)` can lose `this`,
and `(super.f<number>)(...xs)` can leave invalid syntax in the JavaScript. Plain parentheses
and type arguments on a direct call preserve dispatch. Use `super.f<number>(...xs)` and
apply any assertion to the result.

Reading `super.f<number>` as a value also leaves invalid syntax in the loose JavaScript.
Read `super.f` and put the specialized function type on the destination, for example
`const f: (value: number) => number = super.f` for a matching generic method.

`new super.Factory(...x)` uses the regular constructor helper. It accepts an array-like
object when the spread is the only argument and uses `concat` when there are other arguments.

```ts
// ✗ bad
console.log(Math.max(...values));        // values: Set<number>
console.log(Math.max(0, ...u8));         // u8: Uint8Array
class D extends B { go (u8: Uint8Array) { return super.f(...u8); } }

// ✓ good
console.log(Math.max(...Array.from(values)));
console.log(Math.max(0, ...Array.from(u8)));
class D extends B { go (u8: Uint8Array) { return super.f(...Array.from(u8)); } }
```

### 4. Preserve iteration in array destructuring

`const [a] = x` compiles to `a = x[0]` in `loose` mode: `Set`, `Map`, generators and
iterators yield `undefined`.

`const [, ...rest] = x` compiles to `rest = x.slice(1)`. A typed array or string returns
another typed array or string. A `Set` throws because it has no `slice` method. An Array
subclass can return a different array type through `Symbol.species` or change the contents
through an overridden `slice`. Destructuring normally produces a plain array. The same
rules apply to nested patterns, assignments, parameters and `for…of` variables.

Even an unmodified subclass normally inherits a species getter that makes `slice` return
the subclass. The checker reports this change because it is observable through the result's
constructor and `instanceof`. Normalize the input with `Array.from` before destructuring.

Simple index destructuring works for typed arrays. String indexing reads UTF-16 code units,
so it can split a character that string iteration would return whole.

```ts
// ✗ bad
const [first] = someGenerator();
const [, ...rest] = bytes;   // rest is a Uint8Array, not an array

// ✓ good
const [first] = Array.from(someGenerator());
const [, ...rest] = Array.from(bytes);
```

### 5. Do not rely on prototype methods being non-enumerable

In `loose` mode class methods become `Proto.method = function () {}`, i.e. **enumerable**.
`for...in` over a class instance will therefore visit its methods. Iterate own properties
with `Object.keys` / `Object.entries` instead of `for...in` when the receiver may be an
engine object.

## These are safe — do not "fix" them

| pattern | compiled (loose) | why it is fine |
|---|---|---|
| `super.method()` | `Base.prototype.method.call(this)` | correct dispatch for a regular method |
| `super.method` as a value | `Base.prototype.method` | same unbound function as spec |
| `super.field = v` with ordinary writable data properties | `this.field = v` | no setter intercepts the write |
| `[...arguments]`, `f(...arguments)` | `Array.prototype.slice.call(arguments)` | Babel special-cases `arguments` |
| `f(...typedArray)` | `f.apply(_, typedArray)` | array-like object, has `length` — safe only as the sole argument of a **normal** call; a `super.f(...)` call always prepends `this` |
| `[...array]`, `[...tuple]` | `[].concat(array)` | real arrays are spread correctly |
| `[...arraySubclass]` with default iteration and concat behavior | `[].concat(arraySubclass)` | the subclass spreads like a plain array |
| `Array.from(iterable)` | unchanged | always iterates |

## Enforcement

```bash
npm run check:babel-loose
```

The checker (`scripts/check-babel-loose.cjs`) parses `cocos/**/*.ts` with the TypeScript
type checker and fails on:

- Reading or writing an implemented base accessor through `super`, or writing through
  `super` where the current class implements a same-named setter (`super-accessor`).
- Calling a `super` method through a TypeScript wrapper or reading a `super` instantiation
  expression as a value (`super-call`).
- Spreading a known iterable into an array or call when `concat` or array-like indexing
  changes the expansion (`array-spread` and `call-spread`).
- Array destructuring when indexed access or `slice` changes the result (`array-destructure`).

The spread and destructuring rules resolve type-parameter constraints inside unions and
branded intersections. They recognize built-in iterables by their declarations and can
trace simple local constructions of custom iterable classes. A structural `Iterable<T>`
without a known runtime origin may be backed by an array.

It runs in the `<Web> Quality` workflow on every PR, and also before the H5 builds
(`npm run build:dev`, `build:min`, `build:cli-min`) through the `prebuild:*` hooks, so a
local build fails as well. If a finding is intentional, suppress it with a reason in the
comment block directly above the line (on a decorated field the note may sit above the
decorators):

```ts
// babel-loose-ignore-next-line: value is a real array at runtime, keep the allocation-free path
const items = [...this._arrayLike];
```

## Limitations

- Only `cocos/**/*.ts` is scanned; native sources and `.js` files are out of scope.
- Type-only base accessors receive warnings unless a same-named setter in the current class
  makes a write unsafe. The check also reports implemented getters that ignore `this`.
- An alias for `arguments` can lose Babel's handling of the implicit identifier.
- The checker recognizes literal concat opt-outs on declarations and direct prototype
  assignments in enclosing blocks or at the top level of the class's declaring module.
  Changes made through calls, assignments in unrelated branches and individual instance
  writes require manual inspection.
- A computed `super[key]` (dynamic key) cannot be resolved and is skipped.
- Type-based checks skip `any`. Checks on call syntax and known setters still apply.

## Background

- issue [#114](https://github.com/cocos/cocos4/issues/114) — `super` accessor recursion in
  `SkinnedMeshBatchRenderer`, fixed in [#354](https://github.com/cocos/cocos4/pull/354).
- issue [#355](https://github.com/cocos/cocos4/issues/355) — audit of the other `loose`
  mode hazards.
