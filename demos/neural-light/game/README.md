# Sponza 神经光照探针

示例使用 Cocos 测试工程的 Sponza glTF 网格和基础色贴图。它在同一个 Cocos 3D 场景里验证自动布点、首次后台训练、运行时更新 SH、间接漫反射和粗糙间接镜面反射。相机、球灯和骑士可独立移动。

## 运行

从 Cocos4 仓库根目录运行。需要 Node.js 18+、Python 3、Cocos4 构建依赖及 WebGPU 工具链。Sponza 源文件位于 `cocos-test-projects` 的 `assets/resources/light-probe` 下，本次实验使用该仓库的 `3313a4f59df8241f912745024051330091251809`。安装 Pillow 可以将贴图转成 WebP 并缩放到 512 px 以内。

```sh
npm ci
npm run update:native-external
node demos/neural-light/game/build.cjs
python3 demos/neural-light/game/assets/pack-sponza.py --assets /path/to/cocos-test-projects/assets/resources/light-probe
python3 -m http.server 48943 --bind 127.0.0.1 --directory demos/neural-light
```

用桌面 WebGPU 浏览器打开 [Sponza](http://127.0.0.1:48943/game/) 或 [GPU 数值验证](http://127.0.0.1:48943/game/?verify)。`?verify` 会额外比对 GPU 与 CPU 输出，并在 `#verify-state` 提供骑士躯干的包围盒中心、插值权重、系数版本和实际渲染用的 SH 数据。

- 取消「自动巡逻」，在「仅间接漫反射」中移动球灯，可观察站立的骑士受光变化。
- 选「仅间接高光」，改变右侧金属球的粗糙度，可对照它与左侧固定粗糙度的球。
- 修改「探针范围」的尺寸或探针数，点击「重新训练」。展开「查看实际布点」可查看探针俯视分布。重开页面会恢复该体积配置及对应的缓存。

## 从组件到渲染

1. **定义范围。** 可选引擎模块 `light-probe` 提供实验性的 `NeuralProbeVolume`。它描述一个世界轴对齐体积和探针预算，并把求得的位置交给节点上的 Cocos `LightProbeGroup` 建立四面体。Sponza 示例注册了针对这套场景代理的 Worker 求解流程。其他场景接入时需要提供其训练代理。
2. **学习布点。** Worker 在体积内取候选点，排除柱体内部，并用 12 个试采灯位计算间接光。加权聚类根据相邻候选点的光照变化和表面距离拟合探针位置。校准子集用于选择加权强度，并提供等权布点作为回退。另一个空间留出子集用于报告结果。
3. **训练和缓存。** Worker 用简化的静态表面和遮挡代理求三次漫反射传播，将每个探针的入射辐射投影到 9 个球谐基函数，再训练 `3 → 18 → 18 → 27N` 的场景专用 MLP。每个探针输出 9 组线性 RGB 系数。IndexedDB 保存 FP32 权重和探针位置，缓存键包含场景代理、体积参数、训练参数和格式版本。
4. **更新 Cocos 探针。** 移动球灯后，Cocos WebGPU Compute 推理新一组入射辐射 SH。读回后做余弦卷积，批量提交到 `LightProbesData.setRuntimeCoefficients()`。模型仍按 Cocos 原有四面体插值并上传 `CCSH`。系数版本变化会使位置不动的模型重新采样。传入 `null` 可以恢复序列化系数。通过代码创建接收物体时，在给 `MeshRenderer` 赋网格之前设置 `Movable` 和 `bakeSettings.useLightProbe=true`。
5. **计算间接高光。** 此示例在独立构建的标准材质上读取同一组插值后的 SH。从 SH 恢复低频入射辐射，沿视线的反射方向取值，并按粗糙度滤波。高光可以和漫反射分别查看。球灯的直接光仍由 Cocos 处理。

运行时系数更新目前验证的是 Web 端。漫反射传输由静态代理计算，材质接收端支持漫反射和低频镜面反射。该表示适合模糊高光。清晰镜像、镜面多次反弹、焦散和动态角色对间接光的遮挡超出本例的验证范围。二阶 SH 与漫反射辐照度的关系可参见 [Ramamoorthi 和 Hanrahan 的推导](https://graphics.stanford.edu/papers/envmap/)。

## 本机实测

2026-12-01 在 MacBook Air（Apple M5、32 GB）、Chrome 158 硬件 WebGPU 上运行，画布 941 × 529。体积为 17 × 5.78 × 5.8，24 个探针，320 个训练灯位和 320 轮。用隔离浏览器完成一次首次加载和两次重训。

| 阶段 | 平均 FPS | 帧间隔 P95 | 单次帧间隔样本数 |
|---|---:|---:|---:|
| 训练前 | 60.0–60.1 | 18.0–18.1 ms | 119 |
| Worker 自动布点及训练 | 60.0 | 17.6–17.9 ms | 79–88 |
| 模型启用后 | 60.0 | 17.7–17.8 ms | 119–120 |
| 缓存命中（一次） | 60.0 | 17.9 ms | 120 |

- 三次 Worker 往返 **1.335、1.484、1.450 秒**。其中布点 **0.586–0.709 秒**，生成训练样本和拟合所在的模型阶段约 **0.75–0.83 秒**。缓存读取 **0.6 ms**，重开的训练次数为 **0**。帧率来自 `Director.EVENT_AFTER_DRAW`，三轮没有超过 33.3 ms 的样本。浏览器实测使用 60 FPS 上限。
- 骑士躯干中心固定在 `[2.3, 0.91, 0.38]`，关闭直接光。移动球灯后，探针数据版本从 **3 到 4**，躯干实际上传的 SH 最大分量变化 **0.1735**，插值权重相同。躯干内部 260 个对照像素的平均 RGB8 绝对差为 **6.20/通道**。GPU 与 CPU 对比 1,944 个输出，最大绝对误差 **8.38e−9**。
- 自动布点的 133 个空间留出点，相对于场景代理的 RGB 相对 L2 误差从同预算等权布点的 **55.2%** 降到 **51.9%**。该诊断使用四近邻距离加权，最终渲染使用 Cocos 四面体插值。模型在另外 24 个留出灯位上的漫反射相对 L2 误差为 **19.1%**。
- 相同视角和灯位、仅显示间接高光，将右侧金属球粗糙度从 **0.15** 提至 **0.76** 后，球面内部线性亮度 P95−P5 由 **0.1834** 降至 **0.0196**。切到仅间接漫反射时，同一区域的金属球亮度为零。

场景素材来自 [Kevin Kayu 的 Sponza Scene](https://sketchfab.com/3d-models/sponza-scene-725bc7dc88b049a5b38bfa718b218909)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用。此示例分区了部分网格并缩放了基础色贴图。
