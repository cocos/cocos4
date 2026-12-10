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

### 2. Do not spread a non-array into an array literal

`[...x]` compiles to `[].concat(x)`, which only spreads real arrays. A `Set`, `Map`,
iterator, `TypedArray` or `string` is kept as a **single element**.

```ts
// ✗ bad: `[set]` instead of the set's items
const items = [...someSet];

// ✓ good
const items = Array.from(someSet);
```

### 3. Do not spread a non-array-like value into a call

`f(...x)` compiles to `f.apply(_, x)`, which only works when `x` has a `length`.
A `Set`/`Map`/generator silently becomes **zero arguments** (`Math.max(...set)` is `-Infinity`).

```ts
// ✗ bad
console.log(Math.max(...values)); // values: Set<number>

// ✓ good
console.log(Math.max(...Array.from(values)));
```

### 4. Do not array-destructure a non-array iterable

`const [a] = x` compiles to `a = x[0]` in `loose` mode: `Set`, `Map`, generators and
iterators yield `undefined`.

```ts
// ✗ bad
const [first] = someGenerator();

// ✓ good
const [first] = Array.from(someGenerator());
```

### 5. Do not rely on prototype methods being non-enumerable

In `loose` mode class methods become `Proto.method = function () {}`, i.e. **enumerable**.
`for...in` over a class instance will therefore visit its methods. Iterate own properties
with `Object.keys` / `Object.entries` instead of `for...in` when the receiver may be an
engine object.

## These are safe — do not "fix" them

| pattern | compiled (loose) | why it is fine |
|---|---|---|
| `super.method()` | `Base.prototype.method.call(this)` | correct dispatch |
| `super.method` as a value | `Base.prototype.method` | same unbound function as spec |
| `super.field = v` | `this.field = v` | fields live on the instance, same result |
| `[...arguments]`, `f(...arguments)` | `Array.prototype.slice.call(arguments)` | Babel special-cases `arguments` |
| `f(...typedArray)` | `f.apply(_, typedArray)` | array-like, has `length` |
| `[...array]`, `[...tuple]` | `[].concat(array)` | real arrays are spread correctly |
| `Array.from(iterable)` | unchanged | always iterates |

## Enforcement

```bash
npm run check:babel-loose
```

The checker (`scripts/check-babel-loose.cjs`) parses `cocos/**/*.ts` with the TypeScript
type checker, resolves the class hierarchy, and fails on:

- reading/writing an inherited **accessor** through `super` (`super-accessor`);
- spreading a non-array into an array literal (`array-spread`);
- spreading a non-array-like value into a call (`call-spread`);
- array-destructuring a non-array iterable (`array-destructure`).

The spread and destructuring rules only report iterables whose type is **definitely** not an
array at compile time (`Set`, `Map`, iterators, generators, `string`, typed arrays). A generic
`Iterable<T>` is never reported, because it may be backed by a real array at runtime — a
deliberate false negative to keep the check free of false positives.

It runs in the `<Web> Quality` workflow on every PR, and also before the H5 builds
(`npm run build:dev`, `build:min`, `build:cli-min`) through the `prebuild:*` hooks, so a
local build fails as well. If a finding is intentional, suppress it with a reason in the
comment block directly above the line:

```ts
// babel-loose-ignore-next-line: value is a real array at runtime, keep the allocation-free path
const items = [...this._arrayLike];
```

## Limitations

- Only `cocos/**/*.ts` is scanned; native sources and `.js` files are out of scope.
- Bases defined by mixin factories (e.g. `Eventify(Component)`) cannot be resolved. For
  those classes the checker reports `super.<prop>` usages as **warnings** (not errors);
  review them manually.
- The rules are type based: a value typed `any` is never reported.

## Background

- issue [#114](https://github.com/cocos/cocos4/issues/114) — `super` accessor recursion in
  `SkinnedMeshBatchRenderer`, fixed in [#354](https://github.com/cocos/cocos4/pull/354).
- issue [#355](https://github.com/cocos/cocos4/issues/355) — audit of the other `loose`
  mode hazards.
