# 2D 物理试验场

在引擎根目录执行以下命令。

```sh
node tests/physics2d/demo/build.cjs
python3 -m http.server 48761 --bind 127.0.0.1 --directory bin/physics2d-demo
```

打开 [演示](http://127.0.0.1:48761)。后端选择会加载对应的独立 Web 引擎构建。画布显示实际的 Cocos 刚体姿态、碰撞回调和查询结果。场景实验以固定的 1/60 秒步长推进，重置可恢复各物体的起始状态。

## 可玩关卡

通过 [并排对照](http://127.0.0.1:48761/compare.html) 向两份独立构建发送相同的操作。单独操作页选择后端时会重新加载对应的构建。游戏项目在 Creator 的功能裁剪中选择一个后端，不支持运行时在 v2 和 v3 之间切换。

| 关卡 | 两版共有的玩法 | v3 可直接验证的能力 |
| --- | --- | --- |
| 货运站 | 发车给复合货件一个冲量，重力使其落到同速传送带。锁扣受力越过相同阈值时开闸，货件进入收货 Sensor。两版都可补推或手动开闸。 | 表面带速、撞击接近速度和关节过载事件由引擎提供。单独试玩可打开滚动阻力和传送段 Y 轴锁。 |
| 狭道救援 | 点击画布设置目标后驶向目标，通过两处偏轴挡板，先取得信标再进入泊位。过程使用实际刚体、射线、接触和 Sensor。 | 胶囊扫掠看见中心射线错过的障碍，可以在实际接触之前停车。切换盒形可用与 v2 同尺寸的探头对照，切换圆形则可通过原来的直行缝隙。 |

货运站的默认对照使用同一份关卡布置、发车力度 3、带速 2.5 m/s 和开闸阈值 16 N。滚动阻力为 0，Y 轴导向关闭。点「同时发车」可观察两侧的货件都在过载后开闸并进入收货区。阈值改成 0 后，两侧都由手动开闸。改带速或阈值会同步重置场景。

| 效果 | v2 的实现 | v3 的实现 |
| --- | --- | --- |
| 传送带 | 在 `PRE_SOLVE` 调用 `contact.setTangentSpeed()`，接触约束会推动货件。 | 在碰撞体上设置 `tangentSpeed`，由原生表面材质提供。 |
| 自动开闸 | Demo 在每个固定步结束后读取 v2 关节反作用力，达到阈值即解除锁扣，再驱动闸门铰链。 | `Joint2D.breakForce` 使用求解子步检查阈值，Cocos 在固定步结束后派发 `BREAK`，并用同一逻辑驱动闸门铰链。 |
| 撞击速度 | 用接触点相对速度在法线上的投影估算。 | `Contact2DType.HIT` 提供求解器报告的接近速度。两侧数值各有采样口径。 |
| 滚动阻力、平移轴锁 | 可施加阻转力矩或通过关节构造近似效果。 | v3 提供原生 `rollingResistance` 和 `lockPositionY`。 |

还可以试 400 N。相同带速与力度下，本次运行 v2 步末采样的峰值约为 251 N，锁扣保持连接，v3 的原生阈值检查触发了开闸。这个实验同时涉及求解与反力采样方式，数值阈值是同一个玩法参数。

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
| Builtin 交点与切线 | 选择轮廓组合，在画布上点击或拖动 B。默认两个交叉盒子有四个交点。蓝色和橙色箭头分别表示 A 和 B 的切线，画布下方显示坐标与单位方向。 |
| 同节点双盒独立角度 | 在 Box2D v2 或 v3 调 A 的局部角，比较 A 的实际射线命中点和法线。B 自己的姿态和命中值保持原值。修改共用节点角度时，两盒一起转动。 |

### Builtin 几何查询

打开 [交点与切线实验](http://127.0.0.1:48761/?backend=builtin&scenario=intersections)。查询使用两个已初始化的 Builtin Collider2D 的当前世界几何。

```ts
const result = PhysicsSystem2D.instance.intersectColliders(a, b);
for (const { point, tangentsA, tangentsB } of result.points) {
    console.log(point, tangentsA, tangentsB);
}
```

`overlaps` 包含重叠、包含和相切。完全包含时，`points` 可以为空。切线方向按各自的轮廓走向，圆按逆时针。角点可以返回两条相邻边的切线。`segments` 给出共边线段及双方切线，`coincidentBoundary` 用于两圆的整条圆周重合。这个查询使用世界坐标，可在节点移动后立即读取。

### 盒形局部角度

打开 [同节点双盒实验（Box2D v2）](http://127.0.0.1:48761/?backend=v2&scenario=box-angles) 或 [同节点双盒实验（Box2D v3）](http://127.0.0.1:48761/?backend=v3&scenario=box-angles)。两个盒子共用一个节点和一个刚体，各自绕自己的 `offset` 旋转，单位为度。

```ts
const [a, b] = node.getComponents(BoxCollider2D);
a.angle = -25;
b.angle = 35;
a.apply();
b.apply();
```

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

const parts: Collider2D[] = [];
const total = body.attachedColliderCount;
const solidCount = body.getAttachedColliders(parts, false); // 跳过传感器，复用 parts 数组
```

查询按已初始化的组件计数。同节点和显式绑定的碰撞体都会计入，包括已禁用但仍绑定的组件。凹多边形即使分解为多个夹具，也只计入一次。

绑定时，各形状以当前世界姿态换算到目标刚体的坐标中，密度等属性共同决定质量和质心。碰撞回调仍返回原碰撞体，`collider.body` 返回其绑定的刚体。移动部件的节点后，调用 `collider.apply()` 将编辑后的姿态用于重建形状。独立节点可用作编辑锚点，渲染层级可按游戏需要组织。目标刚体销毁后，其绑定夹具会退出物理世界。把 `attachedRigidBody` 设成 `null` 可恢复原有的同节点刚体查找规则。

## Box2D v3 的进阶参数

| API | 用法 |
| --- | --- |
| `PhysicsSystem2D.supportsSurfaceMaterial` | `Collider2D.rollingResistance` 控制滚动阻力，`tangentSpeed` 给接触面设置 m/s 单位的切向速度。两个接触面的速度相加。 |
| `EPhysicsMaterialCombine2D` | 用 `frictionCombine` 和 `restitutionCombine` 分别选择默认、平均、最小、相乘或最大。不同的显式模式按枚举次序选择优先级较高的一项。运行中修改这些材质字段后调用 `apply()`。 |
| `PhysicsSystem2D.supportsHitEvents` | 设置 `collider.enableHitEvents = true` 后用 `collider.on(Contact2DType.HIT, (self, other, hit) => …)` 接收世界命中点、法线和接近速度。系统的 `hitEventThreshold` 单位为 m/s。 |
| `PhysicsSystem2D.supportsJointBreakEvents` | 关节的 `breakForce` 用 N，`breakTorque` 用 N·m。零关闭对应条件。可通过 `joint.on(Joint2D.EventType.BREAK, …)` 监听，组件会在事件发出前解除约束并禁用。 |
| `PhysicsSystem2D.supportsMotionLocks` | `RigidBody2D.lockPositionX` 和 `lockPositionY` 锁定质心的世界轴平移。两项可与 `fixedRotation` 叠加，直接移动节点仍可重定位。 |
