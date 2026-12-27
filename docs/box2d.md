# Box2D for 3D scenes on the XZ plane

Select **Box2D Based Physics System** (基于Box2D的物理系统) under **3D Physics**
in the project's feature settings. Keep using the 3D rigid bodies, colliders,
materials and collision matrix. The engine loads the solver and the default
material during startup. Bullet remains the default. The separate **2D Physics**
selection and its Box2D implementations are unchanged.

## Simulation model

Use this backend when objects at different heights should still collide. Motion,
gravity and forces are projected onto XZ. Rotation is around Y. The node keeps
its height. Kinematic bodies follow their nodes. Dynamic bodies use
short node translations as one-step velocity inputs by default.

- Boxes use rectangles. Spheres and Y-axis capsules, cylinders and cones use
  circles. Use upright colliders. Meshes, terrain, planes, simplex colliders,
  joints, character controllers and debug drawing are unsupported.
- Contacts, triggers, raycasts and sweeps use the projected shapes. A ray
  parallel to Y has no projected length. Copy pooled contact data before the
  callback returns.
- Each physics step uses four Box2D substeps. A different solver can produce
  different contacts, impulses and trajectories from a full 3D simulation.

## Moving dynamic bodies

Dynamic nodes moved with `setPosition` or `setWorldPosition` use the collision
solver automatically. No project code or configuration is required. To restore
the previous teleport behavior for all node translations, set
`physics.nodeDriveAsVelocity` to `false` before world creation.

You can also override the policy on a single Box2D rigid body. Set
`nodeDriveAsVelocity` on `rigidBody.body` to `true` or `false`, or to
`undefined` to inherit the world setting. Use the backend's `teleport(position)`
with a world position for an immediate move of any distance.

- A move up to the largest projected collider width, depth or diameter is
  submitted as a velocity for one physics step. Bodies without shapes use
  0.5 units. Larger moves still teleport. Rotation is applied directly.
- The last target before the step wins. Queries see the current physics
  position until the step runs. Motion locks and contacts constrain the move.
- Linear damping below 1 still affects the move. At 1 or above, full damping
  would erase the temporary velocity. For a target that moves an unlocked
  axis, the backend suspends linear damping on that body for the driven step
  and restores it before publishing transforms. This also affects forces and
  gravity during that step. Velocity-only steps retain full damping.
- The backend restores the previous linear velocity before dispatching events.
  Use one movement source per body. For movement that needs accumulated
  impulses or gravity, use regular velocity or force control.

## Platform support

Each build includes one solver for this backend. The default bundle mode
chooses the implementation at build time.

| Target | Solver |
| --- | --- |
| Web, Node.js, Windows, Android, Mac, Linux, OHOS and generic native | WebAssembly SIMD |
| WeChat games and mini programs, ByteDance, OPPO, vivo and Huawei quick games | WebAssembly MVP via the platform loader |
| iOS, OpenHarmony, Xiaomi, Alipay, Taobao, Migu, Honor, Cocos Runtime, SUD and SUDV2 | JavaScript generated from the scalar solver |

The engine's existing `asmjs` build mode selects JavaScript on all targets, for
example when targeting older browsers. Forcing `wasm` requires the corresponding
Wasm support on the target device, including `CCWebAssembly.instantiate` on
mini-game and runtime targets. JavaScript is typically slower. The loader does
not download a second solver at runtime.

## Engine maintenance

Node drive uses a per-world buffer of 16-byte records. Each record contains
the two body handle words and the XZ velocity components. The adapter divides
by the actual step duration before rounding to float32. The solver binding
saves the current velocity in the same slot, steps the world, snapshots the
poses and restores the saved velocities before calling back into the engine.
Direct velocity writes and impulses still take effect immediately.
Update the TypeScript adapter and all three solver assets together.

The feature is `physics-box2d`. Its 3D selector ID is `box2d`.
Wasm builds load through `pal/wasm`. Run the integration
tests after installing the engine dependencies and its matching native external.

```sh
npx jest --runInBand tests/physics/box2d.test.ts
```

### Rebuilding the checked-in binaries

Only maintainers updating Box2D or its bindings need this step. Use an activated
Emscripten 7.0.0 SDK with CMake, Ninja and Node.js. The portable build uses
`wasm2js` from the SDK and Terser 5.36.0 from `npm ci`. From the repository root run

```sh
emcmake cmake -S scripts/box2d -B scripts/box2d/build/simd -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build scripts/box2d/build/simd --target box2d3
emcmake cmake -S scripts/box2d -B scripts/box2d/build/mvp -G Ninja -DCMAKE_BUILD_TYPE=Release -DBOX2D_DISABLE_SIMD=ON
cmake --build scripts/box2d/build/mvp --target box2d3
cmake -E copy scripts/box2d/build/simd/box2d3.wasm cocos/physics/box2d/vendor/
cmake -E copy scripts/box2d/build/mvp/box2d3-mvp.wasm scripts/box2d/build/mvp/box2d3.asm.js cocos/physics/box2d/vendor/
```

[CMake](../scripts/box2d/CMakeLists.txt) pins the unmodified Box2D v3.2.0 source
by commit and SHA-256. For offline builds append
`-DFETCHCONTENT_SOURCE_DIR_BOX2D=/absolute/path/to/box2d` to both configure commands.
Keep the [C++ bindings](../scripts/box2d/bindings.cpp), [TypeScript adapter](../cocos/physics/box2d/box2d-wasm.ts)
and generated files in sync. Do not copy the intermediate `box2d3.wasm` from
the portable build.

The [Box2D license](../licenses/box2d.txt) covers the solver.
