# 2D 物理公开 API 验证

本表以 [physics-2d-framework 的公开导出](../../cocos/physics-2d/framework/index.ts)为准。JS、WASM 和 v3 分别对应 `box2d`、`box2d-wasm` 和 `box2d-v3`。Jest 以引擎组件和场景入口创建测试对象，使用实际 JS 求解器及两份 WASM 二进制。表中分别记录运行效果、接口回读和待测边界。

在 Creator 的「功能裁剪 → 2D 物理系统」中单选后端，默认仍为 Box2D v2 JS。切换版本需要重新构建。要对比同一场景，请分别构建两份产物。编辑器保留组件元数据，游戏构建和预览按选择裁剪。只有选择 v3 时才保留对应平台的 v3 后端、`CapsuleCollider2D`、`ECapsuleDirection2D` 和关节断裂功能。跨版本脚本应先检查对应的 `supports…` 能力，胶囊组件只用于 v3 资源。

直接使用 ccbuild 时，v3 与单个旧后端混选会报错。全功能扫描同时包含 Builtin、v2 JS 和 v2 WASM，沿用旧后端并裁掉 v3。源码测试可以在同一进程中比较多个后端。[构建选择测试](box2d-v3-build.test.ts) · [构建产物规则](../package-checks/box2d.cjs)

### Box2D 3.2.0 平台验证

#### 原生 JSB

在「功能裁剪 → 2D 物理系统」中单选 Box2D 3.2.0，重新生成并编译原生工程。构建器根据 [模块配置](../../editor/engine-features/render-config.json) 写入 `USE_BOX2D_V3=ON` 和 `USE_BOX2D_JSB=OFF`。后者是 v2 的开关。手动配置 CMake 时也应保持互斥。两个开关同时开启会在配置阶段报错。

[原生 CMake](../../native/cocos/bindings/manual/box2d-v3/CMakeLists.txt) 从 `cocos-engine-external@v4.0.0-11` 的 `sources/box2d-v3/src` 编译 C17 源码。若缓存过早期同名 tag，请刷新至 [856d4cbf](https://github.com/cocos/cocos-engine-external/commit/856d4cbf7c711fbca8a2a7e8743eda776798a3c3)。早期的两个快照都缺少关节溢出求解器的断裂事件修复，原生 v3 配置时会识别旧版 `joint.c` 并提示刷新。

[原生桥](../../native/cocos/bindings/manual/box2d-v3/native-bridge.c) 复用同一仓库 `emscripten/box2d-v3/native/bridge.c` 中的接触、查询和关节逻辑。原生编译时仅将导出标记定义为空，不调用 Emscripten。链接后由 [JSB 注册](../../native/cocos/bindings/manual/jsb_box2d_v3.cpp) 向 JS 暴露 `b2v3jsb`。

[原生加载器](../../cocos/physics-2d/box2d-v3/loader.jsb.ts) 在构建时替换 WASM 加载器。已有脚本仍可等待 `loadWasmModuleBox2DV3()`，在原生平台它只检查并取得 JSB 接口，不读取 WASM。此路径与 `nativeCodeBundleMode` 无关，保留了 iOS 和 OpenHarmony 原有的 `--jitless` 配置。缺少原生绑定时会明确报错，不会切换版本。

世界、刚体、形状和关节使用带世代号的整数句柄。每个物理世界用一个 64 字节的 `ArrayBuffer` 传递顶点、关节参数和查询结果，C 只在调用期间借用缓冲区。JSB 不向脚本开放指针分配和释放函数。正常销毁时由世界回收物理对象，脚本虚拟机退出前再清理仍存活的世界。[JSB 加载与缓冲区测试](box2d-v3-jsb.test.ts) · [原生生命周期测试](../../native/tests/unit-test/src/box2d_v3_test.cpp)

#### Web 和小游戏

Web、微信小游戏和抖音小游戏仍使用 [WASM 加载器](../../cocos/physics-2d/box2d-v3/loader.ts)。将 `nativeCodeBundleMode` 设为 `wasm` 或 `both`。两个模式都需要 WebAssembly。小游戏请关闭使用全功能引擎缓存的「分离引擎」选项，可单独开启「WASM 分包」。宿主缺少所需接口时会拒绝初始化。

| 目标 | 验证内容与边界 |
| --- | --- |
| macOS | ARM64 原生应用在禁用 WebAssembly 的环境运行两组组件场景，并直接调用 47 个 JSB 入口。 |
| iOS | iPhoneOS ARM64 未签名应用编译和链接通过。iOS 26.5 ARM64 模拟器通过两组场景共 56 项断言、47 个 JSB 入口、绑定缺失重试和 3 次脚本虚拟机重启。iPhone 真机待验。 |
| Android | Android 11 ARM64 模拟器在禁用 WebAssembly 后通过两组场景共 52 项断言、47 个 JSB 入口和绑定缺失重试。ARMv7 验证 C 库编译与链接。真机待验。 |
| Windows、Linux、OHOS、OpenHarmony | 已检查 ccbuild 输出及裁剪。另以 clang-cl 和 MinGW 交叉编译 Windows x64 物理库。正式 MSVC 和这些目标上的完整应用运行待验。 |
| Web | 单后端压缩包运行组件和查询测试。 |
| 微信小游戏 | 此前在开发者工具中使用真实 `WXWebAssembly`，主包、普通分包和 Brotli 分包各运行 180 步。游客模式测试入口补充了全局对象别名，使用空渲染后端。[分包回归测试](box2d-v3-wechat.test.ts) |
| 抖音小游戏 | 普通包和 Brotli 分包使用 Cocos 适配器及模拟宿主验证。真实开发者工具和设备运行待验。[加载器回归测试](box2d-v3-loader.test.ts) |

这轮验证通过 ccbuild 和引擎原生模板生成测试应用，未覆盖 Creator 完整导出、手机真机或商店签名。使用原生单元测试工程时启用 `USE_BOX2D_V3`，可用 `--gtest_filter=Box2DV3.*` 验证清理和关节断裂。

执行方式如下。

```sh
npx jest tests/physics2d --runInBand
node --test tests/physics2d/demo/trajectory.test.mjs
```

## 系统与查询

| 公开 API | 测试证据与边界 |
| --- | --- |
| `PhysicsSystem2D.instance / ID / constructAndRegister() / physicsWorld / PhysicsGroup / PHYSICS_NONE / PHYSICS_BUILTIN / PHYSICS_BOX2D / PHYSICS_BOX2D_WASM / PHYSICS_BOX2D_V3` | 启动注册后读实例和后端标志，检查各 Box2D 后端下的标志真值。Builtin 单独运行查询与事件。无后端的启动状态待测。[系统和接触测试](contact-api.test.ts) · [Builtin 基线](physics2d.test.ts) |
| `selector.id / backend / wrapper / physicsWorld / register() / switchTo()` | 游戏中拦截从旧后端到 v3 以及反向的注册和切换，保留原世界和注册表。验证 v3 重建时沿用重力、休眠、调试标志和求解设置，以及旧后端之间的原有行为。[运行时互斥测试](physics-selection-runtime.test.ts) · [选择器测试](physics-selector.test.ts) |
| v2 WASM 世界和夹具的生命周期 | 仅加载 v2 WASM，重复创建和释放空世界 500 次，检查 Embind 句柄数和堆容量。重建世界保留旧句柄，显式释放后检查新世界接触与查询回调、跨场景调试绘制、形状和关节定义释放。[世界释放测试](wasm-world-lifetime.test.ts) |
| `enable / autoSimulation / fixedTimeStep / maxSubSteps / postUpdate() / step() / resetAccumulator() / stepping` | 用位置校验全局暂停、恢复、固定步进上限、禁用自动步进后手动推进，以及非零累积值对下次推进的影响。累计时间正好等于一个固定步时，Builtin 和 v2 保留原来的等待逻辑，v3 立即推进一次。自动步进期间 `stepping` 为 true。Builtin 和 v2 手动步进仍为 false，普通回调操作仍立即执行，显式绑定的重建会延后。v3 手动步进仍为 true。步进期间禁止更改新增的求解器配置，步进异常后检查标志复位。内部方法 `_callAfterStep()` 经组件生命周期间接执行。[共用兼容测试](compatibility.test.ts) · [系统和接触测试](contact-api.test.ts) |
| `gravity / allowSleep / collisionMatrix / PhysicsGroup2D / PhysicsGroup` | 重力产生加速度，v2 保留旧行为，系统属性会记录 `false`，底层世界仍允许自动休眠。JS/WASM 分别校验属性、底层开关和静置 120 步后的睡眠状态。单个刚体可用 `RigidBody2D.allowSleep` 控制，v3 支持全局开关。通过启动配置添加命名组与碰撞矩阵，验证 PLAYER 碰撞和 GHOST 忽略。运行时对活动接触动态修改矩阵后的重过滤待测。[刚体基线](rigid-body.ts) · [组件测试](component-api.test.ts) · [系统和接触测试](contact-api.test.ts) |
| `raycast() / testPoint() / testAABB() / ERaycast2DType / RaycastResult2D` | 三种 Box2D 后端断言 `Any`、`Closest`、`All`、`AllClosest`、掩码、零长度、重建和禁用后的查询。凹多边形用例校验 `All` 返回不同 `fixtureIndex`，`AllClosest` 对同一碰撞体保留最近的夹具，并检查准确的命中坐标、单位法线与比例。v2 射线沿用 `Vec2.equals()`。旧版 JS 空树查询保留原有异常，仅使用过显式绑定的世界在没有代理时返回空结果。Builtin 跑既有点、矩形和射线用例。[共用兼容测试](compatibility.test.ts) · [查询基线](scene-query.ts) |
| `supportsShapeCast / shapeCast() / ShapeCastGeometry2D` | v3 实测圆、盒、胶囊扫掠，覆盖旋转、初始重叠、掩码、四种模式、零位移和非法半径。初始重叠按夹具过滤，拆分后的同一多边形仍可能命中其他夹具的内部边。v2 JS/WASM 断言能力为 false 并抛出后端不支持错误。[v3 测试](box2d-v3.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `supportsColliderIntersections / intersectColliders() / IColliderIntersection2D` | Builtin 验证世界交点、双方单位切线、角点多切线、包含、相切、共边、圆周重合及即时变换刷新。共边测试按 1° 遍历 0° 至 89°，交换查询顺序，并区分近平行交叉。查询独立于碰撞事件和分组，Box2D 返回不支持。[Builtin 几何测试](builtin-intersection.test.ts) |
| `clearContacts() / on() / off()` | 系统及碰撞体回调断言双方对象与取消订阅。运行中清除后可再次报告新的接触。WASM v2 保留活动包装对象至 END，JS v2 和 v3 的测试场景清除后无此次 END。[系统和接触测试](contact-api.test.ts) |
| `debugDrawFlags / EPhysics2DDrawFlags` | 三种 Box2D 后端回读 Shape、Aabb、None。v2 开关调试绘制时断言清理并复用 Graphics 节点。v3 断言活动碰撞体的形状、AABB 和关闭绘制时提交的 Graphics 调用。v3 当前实现支持 Shape 和 Aabb。其余标志在各后端的绘制效果与实际像素待验。[调试绘制基线](debug-draw.ts) · [系统和接触测试](contact-api.test.ts) · [v3 测试](box2d-v3.test.ts) |

## 求解参数

| 公开 API | 测试证据与边界 |
| --- | --- |
| `configureSolver() / supportsSolverOption() / IPhysics2DSolverOptions` | 覆盖三种 Box2D 后端各选项能力、运行期修改、失败时避免部分写入，以及步进中调用报错。验证了 `physics.physics2D` 为 v2 JS/WASM 设置启动迭代数、为 v3 设置启动限速。v2 WASM 和 v3 冷启动来自独立的浏览器构建验证。[求解选项测试](solver-options.test.ts) · [系统和接触测试](contact-api.test.ts) |
| `velocityIterations / positionIterations` | v2 JS 启动值回读，JS/WASM v2 对照速度迭代数对碰撞响应及位置迭代数对重叠分离的独立影响。v3 用独立求解子步。[求解选项测试](solver-options.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `continuousCollision / warmStarting` | v2 JS 断言底层世界开关值，v2 WASM 断言不支持。v3 对照开启和关闭连续碰撞时高速物体能否穿过静态墙，并对照热启动对短时间堆叠支撑的影响。刚体 `bullet` 另有动态薄体碰撞测试。[求解选项测试](solver-options.test.ts) · [v3 测试](box2d-v3.test.ts) · [组件测试](component-api.test.ts) |
| `restitutionThreshold / maximumLinearSpeed` | v3 分别断言阈值改变反弹、限速控制实际速度，单位为 m/s。[v3 测试](box2d-v3.test.ts) |
| `hitEventThreshold / supportsHitEvents` | v3 以相同的入射速度对照两个撞击阈值，验证仅超过阈值的物体产生撞击事件。v2 JS 显式拒绝该选项。阈值单位为 m/s。[撞击与断裂测试](impact-api.test.ts) |
| `solverSubStepCount` | v3 对照不同子步数对接触穿透恢复的影响。v2 JS 断言显式传入该选项会报错。[v3 测试](box2d-v3.test.ts) · [求解选项测试](solver-options.test.ts) |
| `contactTuning / IPhysics2DContactTuning.hertz / dampingRatio / pushSpeed` | v3 用实际相互穿透的形状，分别对照频率、阻尼比及推离速度对接触分离的影响。[v3 测试](box2d-v3.test.ts) · [系统和接触测试](contact-api.test.ts) |

## 刚体与碰撞体

| 公开 API | 测试证据与边界 |
| --- | --- |
| `RigidBody2D.type / group / enabledContactListener / bullet / impl / ERigidBody2DType` | 三种 Box2D 后端测试四种刚体模式切换、碰撞体组覆盖刚体组、传感器事件的接收开关和高速刚体命中薄动态夹具。检查 `impl` 存在。活跃夹具上运行时切换 `bullet` 或接触监听的差值待测。[组件测试](component-api.test.ts) |
| `allowSleep / awakeOnLoad / isAwake() / sleep() / wakeUp() / getSleepThreshold() / setSleepThreshold()` | 初始化连夹具一起休眠、手动睡眠与唤醒、自动休眠均有实际状态断言。睡眠阈值断言 v3 影响低速刚体的唤醒状态，v2 JS/WASM 拒绝此选项。[组件测试](component-api.test.ts) · [v3 测试](box2d-v3.test.ts) |
| `gravityScale / linearDamping / angularDamping / fixedRotation / linearVelocity / angularVelocity / getMass() / getInertia()` | 三种 Box2D 后端校验实际速度、角度、质量和转动惯量。覆盖动态和运动学刚体的预设速度、启停恢复和禁用期间改值。v3 初始休眠后显式唤醒恢复预设速度，若碰撞已经唤醒则沿用求解结果。v3 还校验角度环绕、无夹具时施力，以及重建夹具后质量更新。[组件测试](component-api.test.ts) · [共用兼容测试](compatibility.test.ts) · [v3 测试](box2d-v3.test.ts) |
| `PhysicsSystem2D.supportsMotionLocks / RigidBody2D.lockPositionX / lockPositionY` | v3 验证初始化、运行中修改和解除锁定，旋转过的刚体仍沿世界轴锁定，且轴锁与 `fixedRotation` 独立。旧后端拒绝启用。[v3 测试](box2d-v3.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `getLocalVector() / getWorldVector() / getLocalPoint() / getWorldPoint() / getLocalCenter() / getWorldCenter() / getLinearVelocityFromWorldPoint()` | 带平移、旋转和偏心碰撞体的刚体实际数值断言。结合力学用例检查场景坐标与求解单位的换算 `PHYSICS_2D_PTM_RATIO`。[组件测试](component-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `applyForce() / applyForceToCenter() / applyTorque() / applyLinearImpulse() / applyLinearImpulseToCenter() / applyAngularImpulse()` | 断言实际线速度和角速度。夹具偏心时，v2 沿用在刚体原点施加 `applyLinearImpulseToCenter()` 的行为，v3 在质心施加冲量。[组件测试](component-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `Collider2D.tag / group / density / sensor / friction / restitution / offset / body / impl / apply() / worldAABB / TYPE / editing` | 标签传到事件，组影响命中，密度改变质量，传感器触发但不拦截，摩擦和恢复系数影响运动。断言形状偏移、AABB、同节点刚体与重建。禁用后 v2 普通碰撞体保留原来的空包围盒，显式绑定的碰撞体返回零尺寸。圆和多边形 `TYPE` 有明确断言。`editing` 为属性回读，编辑器操作待验。[组件测试](component-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `Collider2D.attachedRigidBody` | 验证子节点和独立节点的盒、圆、多边形合用刚体，v3 另测胶囊。比较旋转、缩放、实际几何、查询、质量、运行中换绑与目标启停、销毁和重建。非均匀缩放与子节点旋转产生剪切时，盒子使用四顶点多边形。独立节点启停保留绑定姿态，重新指定目标或调用 `apply()` 才重新采样。换绑保留旧夹具的起止事件，回调中再次换绑只留下最终目标上的夹具。Prefab 实例化后引用其克隆刚体。Builtin 拒绝显式绑定。[复合碰撞体验证](compound-collider.test.ts) |
| `RigidBody2D.attachedColliderCount / getAttachedColliders(out, includeSensors = true)` | 查询同节点和显式绑定的碰撞体组件，多夹具只计一次，支持复用数组和排除传感器。覆盖换绑、销毁、跨场景及组件禁用。Builtin 无刚体绑定，结果为空。[绑定查询测试](attached-colliders.test.ts) |
| `PhysicsSystem2D.supportsSurfaceMaterial / Collider2D.rollingResistance / tangentSpeed / frictionCombine / restitutionCombine / EPhysicsMaterialCombine2D` | v3 独立对照滚动衰减、传送带方向和接触面速度叠加、摩擦与反弹混合。接触快照报告实际系数，运行中可应用到现有接触。验证旧场景默认值以及旧后端拒绝应用高级参数。[表面材质测试](surface-material.test.ts) |
| `BoxCollider2D.size / worldPoints`、`CircleCollider2D.radius / worldPosition / worldRadius`、`PolygonCollider2D.points / worldPoints / threshold`、`ECollider2DType` | 断言盒顶点、旋转多边形顶点、圆世界中心与半径，并用查询确认边界。v2 WASM 普通圆保留原绑定，当前库缺少 `CircleShapeGetRadius` 时仍抛出异常。仅显式绑定的圆使用新路径，禁用后也能取得缩放半径。v3 测试凹多边形分解面积。`threshold` 为回读覆盖，编辑器轮廓简化待验。[组件测试](component-api.test.ts) · [v3 测试](box2d-v3.test.ts) |
| `BoxCollider2D.angle` | 验证同节点两个盒子的独立角度、运行中修改并应用、实际射线/点查询、序列化默认值、单独盒形与跨节点绑定的旋转。覆盖 Builtin、Box2D v2 JS/WASM/JSB、Box2D v3 WASM。[盒角度测试](box-collider-angle.test.ts) |
| `CapsuleCollider2D.radius / height / direction`、`ECapsuleDirection2D` | v3 测默认值和序列化、横竖方向、旋转、轴向与径向缩放、偏移、点与 AABB 查询、射线、禁用/重启、质量和退化为圆。v2 JS 直接断言构造胶囊形状时报错。其他旧后端走同一缺能力分支，独立运行待验。[胶囊测试](capsule.test.ts) · [选择器](../../cocos/physics-2d/framework/physics-selector.ts) |

## 关节

| 公开 API | 测试证据与边界 |
| --- | --- |
| `Joint2D.anchor / connectedAnchor / connectedBody / body / impl / TYPE / collideConnected / apply()`、`EJoint2DType` | 三种 Box2D 后端验证实际局部锚点、连接世界、禁用/启用和重建。静止重叠时打开 `collideConnected` 并调用 `apply()`，JS 和 v3 立即重新检测，v2 WASM 等待新的重叠。重复应用时无重复 BEGIN/END。v3 验证禁用、销毁和改绑关节后静止形状恢复碰撞，并验证多个关节同时限制碰撞时只有解除最后一个限制才恢复。v2 JS/WASM 的此开关也过滤传感器事件。Box2D v3 的传感器采用独立重叠查询，依据碰撞分组过滤，关节开关不影响其重叠事件。[关节测试](joint-api.test.ts) |
| `Joint2D.breakForce / breakTorque / EventType.BREAK / supportsJointBreakEvents` | v3 分别用实际力和扭矩超过阈值，验证关节先解除约束并禁用，再由关节与物理系统派发一次事件。检测同一物理步内多关节断裂和重新启用后的恢复。力使用牛顿，扭矩使用牛顿米，设为 0 关闭该条件。[撞击与断裂测试](impact-api.test.ts) |
| `DistanceJoint2D.maxLength / autoCalcDistance`、`SpringJoint2D.frequency / dampingRatio / distance / autoCalcDistance` | 检查自动长度、最大长度、松弛区、弹簧平衡长度及运行时目标变化。v2 运行时设置场景单位的弹簧长度后调用 `apply()`，v3 直接更新。对照弹簧频率对响应速度、阻尼对过冲幅度的独立影响。[关节测试](joint-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `FixedJoint2D.frequency / dampingRatio`、`WheelJoint2D.angle / enableMotor / maxMotorTorque / motorSpeed / frequency / dampingRatio` | 验证固定约束，单独对照其频率和阻尼对受冲量后转角的影响。验证轮悬挂回弹、马达扭矩限制、反转和禁用。车轮频率与阻尼各自的差值待测。[关节测试](joint-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `HingeJoint2D.enableLimit / lowerAngle / upperAngle / enableMotor / maxMotorTorque / motorSpeed` | 断言马达转动至角度限制、扭矩为零与非零的差值、禁用后保持角度。[关节测试](joint-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `SliderJoint2D.angle / autoCalcAngle / enableLimit / lowerLimit / upperLimit / enableMotor / maxMotorForce / motorSpeed` | 断言自动轴角度、指定轴与行程、力为零与非零的差值、反向滑动。[关节测试](joint-api.test.ts) · [共用兼容测试](compatibility.test.ts) |
| `MouseJoint2D.target / frequency / dampingRatio / maxForce / update()` | v2 JS/WASM 向节点注入触摸事件，实际拖动并释放刚体，经由帧更新。直接 `target` 写入有回读，频率、阻尼、最大力各自的物理差值及真机触控待测。v3 添加组件时报不支持。[关节测试](joint-api.test.ts) |
| `RelativeJoint2D.maxForce / maxTorque / correctionFactor / linearOffset / angularOffset / autoCalcOffset` | v2 JS/WASM 计算预设偏移，追踪运行时修改的线性与角度目标。最大力、最大扭矩和修正系数一同参与用例，独立差值待测。v3 添加组件时报不支持。[关节测试](joint-api.test.ts) |

## 接触回调与工具

| 公开 API | 测试证据与边界 |
| --- | --- |
| `Contact2DType.BEGIN_CONTACT / END_CONTACT / PRE_SOLVE / POST_SOLVE`、`IPhysics2DContact.colliderA / colliderB / isTouching()` | 断言刚体真实碰撞与传感器接触的双端对象。v2 JS/WASM 触发 PRE/POST，v3 提供接触开始和结束通知。v3 验证同一物理步前禁用再启用重叠刚体时，先结束旧接触再报告新接触，实际分离时报告新接触的结束。两个传感器相交只派发一对开始与结束。测试销毁节点、刚体、碰撞体和回调中销毁，检查 END 只派发一次且其他节点仍可访问。v2 保留先添加碰撞体再加刚体时的原有监听语义。仅被重建的夹具监听时，普通碰撞体的 `apply()` 在 JS 触发 END，在 WASM 不触发。显式换绑则始终先结束旧接触。`Contact2DType.None` 是事件标记，没有独立发射用例。[系统和接触测试](contact-api.test.ts) · [共用兼容测试](compatibility.test.ts) · [v3 测试](box2d-v3.test.ts) |
| `Collider2D.enableHitEvents / Contact2DType.HIT / IPhysics2DHitEvent` | v3 验证碰撞体按需订阅，两端回调各自获得从 self 指向 other 的世界法线，系统每次撞击派发一次。断言世界命中点、以 m/s 表示的入射速度、Sensor 过滤、运行时退出，以及事件回调禁用或销毁碰撞体后停止剩余通知。[撞击与断裂测试](impact-api.test.ts) |
| `IPhysics2DContact.getWorldManifold() / getManifold() / getImpulse()`、`IPhysics2DWorldManifold / IPhysics2DManifold / IPhysics2DManifoldPoint / Physics2DManifoldType / IPhysics2DImpulse` | v2 JS/WASM 验证真实世界接触点、法线、局部流形和求解产生的冲量。流形各类型、每个字段及切向冲量的精确值待测。v3 BEGIN 提供世界流形，局部流形调用抛错，`getImpulse()` 返回 null。[系统和接触测试](contact-api.test.ts) |
| `disabled / disabledOnce / setFriction() / getFriction() / setRestitution() / getRestitution() / setTangentSpeed() / getTangentSpeed()` | v2 JS/WASM 验证接触能被禁用、单次禁用后可恢复求解、材质写入回读以及传送带切向运动。v3 读接触材质快照，停用和写入操作抛错。[系统和接触测试](contact-api.test.ts) |
| `Physics2DUtils.PolygonPartition.ConvexPartition()`、`Physics2DUtils.PolygonSeparator.ConvexPartition() / ForceCounterClockWise() / IsCounterClockWise()` | 精确检查前者的分解顶点坐标。后者断言顺逆时针、线段边界、纠正顺序与幂等、凸输入保持形状、凹输入分解的凸性及面积。[工具测试](utilis.ts) |
| `loadWasmModuleBox2D()` | 常规加载有 Jest 覆盖。启用 `LOAD_BOX2D_MANUALLY` 的独立 Web 构建在 Chrome 验证了显式加载前尚未注册物理系统、并发调用共享加载，以及加载后真实刚体可推进。[WASM 实例化源文件](../../cocos/physics-2d/box2d-wasm/instantiate.ts) |

## 平台与 Demo

- Builtin 提供查询和重叠通知。原回归会切换到 Builtin，刚体动力学、Box2D 关节、求解调参和 v3 独有接口的覆盖以上述 Box2D 后端为准。[Builtin 基线](physics2d.test.ts)
- 原生 v2 JSB 单独构建 macOS Arm64 应用，JS 使用保留原生类继承的构建目标。临时运行器复用刚体、碰撞体、查询、关节、接触及求解器测试，在真实 `b2jsb.World` 上通过 63 项，包含跨节点复合碰撞体、Prefab 引用、接触回调换绑、同节点双盒独立角度及高级功能能力检查。本次另用 macOS Arm64 运行器对复合形状、剪切、事件及全局休眠策略做了 34 项检查。场景仅启用物理验证所需的生命周期。编辑器、实际原生渲染以及 Android/iOS 设备运行待验。[JSB 世界封装](../../cocos/physics-2d/box2d-jsb/physics-world.ts)
- Worker 轨迹测试从同一份快照创建独立的 Box2D v3 WASM 世界。Node 断言实际轨迹、接触、输入边界、可复现结果及 Worker 消息往返。Chrome 试玩确认两个发射角度均走 Cocos WorkerPool 的实际 Worker 后端，首次接触步和全部坐标与主线程一致，任务等待期间页面持续收到动画帧回调。小游戏及设备平台性能待验。[Worker 测试](demo/trajectory.test.mjs) · [Demo](demo/README.md)
