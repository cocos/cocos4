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

`Reflect.get/Reflect.set` are runtime built-ins: no transform rewrites them, and the
explicit receiver keeps `this` pointing at the instance. The same effect can be achieved
with `Object.getOwnPropertyDescriptor(Base.prototype, 'prop')` and `.get.call(this)`.

The same rule applies inside class field initializers (instance and `static`), and to
`super['prop']` with a string literal key. For a static member the receiver is the base
class itself: `Reflect.get(Base, 'prop', this)`. `super.getter()` is covered as well: the
base getter runs with the prototype as `this` before its result is called.

The checker does not inspect whether the getter body actually uses `this`, so reading an
inherited accessor is reported even when the getter is a constant (e.g. `get version () {
return 1; }`). That is deliberate conservatism: such a read is safe today but breaks the
moment the getter starts using instance state.

An accessor **declared by a class implementation** is an error. A `get`/`set` signature
declared only by an interface, another type-only construct, `.d.ts`, or a `declare class` is a
**warning**: such a declaration does not prove that the runtime base implements it as an
accessor — it may be a data property. If the runtime base really is an accessor,
reading/writing it through `super` is unsafe; verify manually. An auto-accessor class field
(`accessor value = 1`) is emitted as a getter/setter and is covered as a class accessor. An abstract class with a concrete getter/setter still has a
runtime implementation; the check looks at the accessor body, not at whether the class is
abstract.

### 2. Do not spread a non-array into an array literal

`[...x]` compiles to `[].concat(x)`, which only spreads real arrays. A `Set`, `ReadonlySet`,
`Map`, `ReadonlyMap`, iterator, `TypedArray` or `string` is kept as a **single element**. An
`Array` subclass (`class IndexArray extends Array<number>`) *is* a real array and is spread
correctly.

```ts
// ✗ bad: `[set]` instead of the set's items
const items = [...someSet];

// ✓ good
const items = Array.from(someSet);
```

### 3. Do not spread a non-array-like value into a call

`f(...x)` compiles to `f.apply(_, x)` **only when the spread is the only argument**. That
form works for any object with a `length` (typed arrays, `arguments`). A `Set`/`Map`/
generator silently becomes **zero arguments** (`Math.max(...set)` is `-Infinity`), and a
primitive string has a `length` but is not an object, so `f(...someString)` throws a
`TypeError` (`CreateListFromArrayLike called on non-object`).

With leading or trailing arguments Babel builds a real array instead:

```js
f(0, ...x)   // → f.apply(_, [0].concat(x))
f(...x, 1)   // → f.apply(_, x.concat([1]))
```

Only real arrays are spread by `concat`, so a typed array becomes a single argument
(`Math.max(0, ...u8)` is `NaN`) and `x` may not even have a `concat` method
(`Uint8Array.concat` is `undefined` → `TypeError`). In these positions **only arrays are
safe**. The implicit `arguments` is exempt: Babel rewrites it to
`Array.prototype.slice.call(arguments)` in a normal call, so it spreads correctly in any
position.

`super` calls are a third case: Babel always prepends `this`, even when the spread is the
only argument.

```js
super.f(...x)   // → f.call.apply(f, [this].concat(x))
super(...x)     // → Base.call.apply(Base, [this].concat(x)) || this
```

So `super.f(...u8)` / `super(...u8)` behave like the "other arguments" case and only accept
real arrays (or the implicit `arguments`). TypeScript wrappers (`!`, `as`, type assertions)
and redundant parentheses are erased by `@cocos/rollup-plugin-typescript` before babel runs,
so the checker treats them as transparent: `(super.f as T)(...x)` is checked exactly like
`super.f(...x)`.

`new super.Factory(...x)` is different: Babel emits `_construct(Ctor, x)`, so it follows the
normal `new` rules and accepts array-like arguments; it is not treated as a `super` call.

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

### 4. Do not array-destructure a non-array iterable

`const [a] = x` compiles to `a = x[0]` in `loose` mode: `Set`, `Map`, generators and
iterators yield `undefined`.

`const [, ...rest] = x` compiles to `rest = x.slice(1)`. For a typed array or a string this
returns the same typed array/string, not an array, so `rest.push` is missing. A simple
`const [a] = x` is index access and is safe for those types.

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
| `super.field = v` | `this.field = v` | fields live on the instance, same result |
| `[...arguments]`, `f(...arguments)` | `Array.prototype.slice.call(arguments)` | Babel special-cases `arguments` |
| `f(...typedArray)` | `f.apply(_, typedArray)` | array-like object, has `length` — safe only as the sole argument of a **normal** call; a `super.f(...)` call always prepends `this` |
| `[...array]`, `[...tuple]` | `[].concat(array)` | real arrays are spread correctly |
| `[...arraySubclass]` | `[].concat(arraySubclass)` | `concat` spreads every real array, subclasses included |
| `Array.from(iterable)` | unchanged | always iterates |

## Enforcement

```bash
npm run check:babel-loose
```

The checker (`scripts/check-babel-loose.cjs`) parses `cocos/**/*.ts` with the TypeScript
type checker and fails on:

- reading/writing an inherited **accessor** through `super` (`super-accessor`): an error when
  the accessor has a class implementation, a warning when it is declared only by an interface,
  `.d.ts`, `declare class` or another type-only construct; includes class field initializers
  and static members;
- spreading a non-array into an array literal (`array-spread`);
- spreading a value into a call (`call-spread`): a definitely non-array-like value as the
  only argument of a normal call, or when other arguments are present / the call is
  `super(...)` or `super.f(...)` (those only accept real arrays);
- array-destructuring a non-array iterable (`array-destructure`).

The spread and destructuring rules resolve type-parameter constraints, branded intersections
and built-in iterable declarations, and report when at least one possible type is definitely
not an array (`Set`, `ReadonlySet`, `Map`, `ReadonlyMap`, iterators, generators, `string`,
typed arrays). An `Array` subclass is a real array, while a `Uint8Array` subclass is reported
even when its name does not end in `Array`. A union is treated conservatively: a known
non-array constituent is enough to report, except where the generated code is safe for every
constituent (for example a sole `apply` argument that only needs `length`). A generic
`Iterable<T>` is never reported, even as a type parameter constraint, because it may be backed
by a real array at runtime — a deliberate false negative to keep the check free of false
positives.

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
- For `super`, the member is resolved through the declared base type. An accessor declared by
  a class implementation is an error; a `get`/`set` or property signature declared only by an
  interface, `.d.ts`, `declare class` or another type literal is a warning, because the
  runtime implementation may be a data property. An `any`-typed base is skipped, like the
  other rules.
- The accessor rule is conservative: a getter that ignores `this` is still reported, because
  the same call site breaks as soon as the getter starts using instance state.
- The spread rules only report types that are definitely not arrays. A local `IArguments`
  variable (`const a = arguments; f(0, ...a)`) is therefore not reported, although Babel only
  special-cases the implicit `arguments` identifier.
- An `Array` subclass is assumed to be concat-spreadable. An explicit
  `Symbol.isConcatSpreadable = false` (or an instance-level override) is not modeled, so
  `[...x]` on such a subclass is not reported.
- A computed `super[key]` (dynamic key) cannot be resolved and is skipped.
- The rules are type based: a value typed `any` is never reported.

## Background

- issue [#114](https://github.com/cocos/cocos4/issues/114) — `super` accessor recursion in
  `SkinnedMeshBatchRenderer`, fixed in [#354](https://github.com/cocos/cocos4/pull/354).
- issue [#355](https://github.com/cocos/cocos4/issues/355) — audit of the other `loose`
  mode hazards.
