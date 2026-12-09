# 2D 物理试验场

在引擎根目录执行以下命令。

```sh
node tests/physics2d/demo/build.cjs
python3 -m http.server 48761 --bind 127.0.0.1 --directory bin/physics2d-demo
```

打开 [演示](http://127.0.0.1:48761)。后端选择会加载对应的独立 Web 引擎构建。画布显示实际的 Cocos 刚体姿态、碰撞回调和查询结果。场景实验以固定的 1/60 秒步长推进，重置可恢复各物体的起始状态。

## 可玩关卡

通过 [并排对照](http://127.0.0.1:48761/compare.html) 向两个独立的引擎实例发送相同的操作。也可以在单独操作页切换后端和调整关卡参数。

| 关卡 | 两版共有的玩法 | v3 可直接验证的能力 |
| --- | --- | --- |
| 货运站 | 发车给多碰撞体货物一个冲量，经重力落到运输面，经过铰链闸门进入收货 Sensor。玩家可补推或手动开闸。 | 接触传送带继续运货，撞击回调报告接近速度，锁扣在受力越过阈值时断开。带速、滚动阻力和断裂阈值可调，也可观察货物落台后短时锁定世界 Y 轴。 |
| 狭道救援 | 点击画布设置目标后驶向目标，通过两处偏轴挡板，先取得信标再进入泊位。过程使用实际刚体、射线、接触和 Sensor。 | 胶囊扫掠看见中心射线错过的障碍，可以在实际接触之前停车。切换盒形可用与 v2 同尺寸的探头对照，切换圆形则可通过原来的直行缝隙。 |

货运站默认用力度 3 发车。v3 默认带速 2.5 m/s、锁扣 16 N，货物会撞闸、触发断裂并进入收货区。v2 在相同力度下会滑行后停下。v2 可重置后用力度 4 发车，并手动开闸送货。开启 v3 轴锁后，可以观察落台后的导向段和解除导向后进入闸门的过程。

狭道救援默认目标在泊位。先直接驶向目标，观察 v2 撞到挡板、v3 胶囊提前停车。重置后按画布标记的三个航点依次操作，每次点击航点，再按空格或点「驶向目标」。三个航点的场景坐标依次为 `(310, 120)`、`(310, 221)` 和 `(550, 163)`。

## 专项实验

| 实验 | 操作和预期现象 |
| --- | --- |
| 射线、扫掠与胶囊 | 射线擦过障碍。v3 的圆、盒、胶囊扫掠命中并显示命中比例和法线。v3 胶囊与 v2 盒形下落均触发落地事件。 |
| 摩擦、弹性与求解设置 | 右侧默认比左侧弹得高、滑得短。可单独调右侧的弹性和摩擦。v3 还可调求解子步，或把反弹阈值升至 12 m/s，观察这次下落的反弹消失。 |
| 六种关节 | 同时观察距离、弹簧、固定、铰链、滑动和车轮。切换马达方向可反转铰链和滑块，修改频率可改变弹簧振动。 |
| Sensor 与碰撞分组 | 默认圆体穿过 Sensor，收到一次进入和离开，再由闸门挡住。关闭闸门分组后应穿过闸门。关闭 Sensor 后应被第一个区域挡住。 |
| 复合碰撞体与轴锁 | 翼板和独立圆形都绑定刚体 A，受力后随 A 移动。开启换绑后，圆形在运行中改挂到 B，A/B 的质量随之重新计算。v3 可选世界 X 或 Y 轴锁，检查 A 沿该轴的位移。 |
| 表面材质与撞击 | 在 v3 中落到传送带上，比较正负切向速度和摩擦混合规则引起的位移。把撞击阈值升到 20 m/s 后，这次落地仍搬运物体，撞击计数应为零。 |
| 可断裂关节 | 在 v3 中同时加载两个悬挂物。左侧默认的 4 N 阈值会触发一次断裂并落地，右侧 80 N 继续悬挂。把左侧设为 0 可关闭拉力断裂阈值。 |
| Worker 轨迹预测 | 只在 v3 构建中提供。调整发射角和速度，用同一份快照分别在页面和 Worker 中运行，比较首次接触步、轨迹坐标和耗时。 |

Worker 实验通过现有的 Cocos `WorkerPool` 调度。任务收到重力、发射参数和静态障碍的数值快照，用同一个 Box2D v3 WASM 在独立世界中求解，并转移轨迹数组。每次对比重复求解 64 次以便观察短任务的调度开销。计算时间包含临时世界的创建、步进与销毁，Worker 往返还包括消息和首次初始化。页面会统计等待 Worker 期间收到的动画帧回调。场景刚体、同步查询与碰撞回调继续由页面中的物理世界处理。

运行独立预测的回归测试。

```sh
node --test tests/physics2d/demo/trajectory.test.mjs
```

完整接口与平台验证范围见 [2D 物理 API 验证](../API-COVERAGE.md)。

## 将多个节点的碰撞体拼成一个刚体

在 Creator 的碰撞体组件上设置 `attachedRigidBody`，或通过脚本设置同场景中的目标组件。

```ts
const body = vehicle.getComponent(RigidBody2D)!;
leftWing.getComponent(BoxCollider2D)!.attachedRigidBody = body;
rightWing.getComponent(BoxCollider2D)!.attachedRigidBody = body;
```

绑定时，各形状以当前世界姿态换算到目标刚体的坐标中，密度等属性共同决定质量和质心。碰撞回调仍返回原碰撞体，`collider.body` 返回其绑定的刚体。移动部件的节点后，调用 `collider.apply()` 将编辑后的姿态用于重建形状。独立节点可用作编辑锚点，渲染层级可按游戏需要组织。目标刚体销毁后，其绑定夹具会退出物理世界。把 `attachedRigidBody` 设成 `null` 可恢复原有的同节点刚体查找规则。

## Box2D v3 的进阶参数

| API | 用法 |
| --- | --- |
| `PhysicsSystem2D.supportsSurfaceMaterial` | `Collider2D.rollingResistance` 控制滚动阻力，`tangentSpeed` 给接触面设置 m/s 单位的切向速度。两个接触面的速度相加。 |
| `EPhysicsMaterialCombine2D` | 用 `frictionCombine` 和 `restitutionCombine` 分别选择默认、平均、最小、相乘或最大。不同的显式模式按枚举次序选择优先级较高的一项。运行中修改这些材质字段后调用 `apply()`。 |
| `PhysicsSystem2D.supportsHitEvents` | 设置 `collider.enableHitEvents = true` 后用 `collider.on(Contact2DType.HIT, (self, other, hit) => …)` 接收世界命中点、法线和接近速度。系统的 `hitEventThreshold` 单位为 m/s。 |
| `PhysicsSystem2D.supportsJointBreakEvents` | 关节的 `breakForce` 用 N，`breakTorque` 用 N·m。零关闭对应条件。可通过 `joint.on(Joint2D.EventType.BREAK, …)` 监听，组件会在事件发出前解除约束并禁用。 |
| `PhysicsSystem2D.supportsMotionLocks` | `RigidBody2D.lockPositionX` 和 `lockPositionY` 锁定质心的世界轴平移。两项可与 `fixedRotation` 叠加，直接移动节点仍可重定位。 |
