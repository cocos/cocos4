# Sponza 场景重光照

该示例使用 Cocos 测试工程的 Sponza glTF 网格和基础色贴图构建可交互的 Cocos 3D 场景。可调整相机朝向和位置、球灯位置和颜色、骑士位置和朝向，并切换直接光和神经间接光。骑士由 Cocos MeshRenderer 及节点动画组成，默认巡逻。

## 运行

从 Cocos4 仓库根目录运行。需要 Node.js 18+、Python 3、Cocos4 构建依赖及 WebGPU 工具链。Sponza 源文件位于 `cocos-test-projects` 的 `assets/resources/light-probe` 下，本次实验使用该仓库的 `3313a4f59df8241f912745024051330091251809`。安装 Pillow 可以将贴图转成 WebP 并缩放到 512 px 以内。

```sh
npm ci
npm run update:native-external
node demos/neural-light/game/build.cjs
python3 demos/neural-light/game/assets/pack-sponza.py --assets /path/to/cocos-test-projects/assets/resources/light-probe
python3 -m http.server 48943 --bind 127.0.0.1 --directory demos/neural-light
```

用桌面 WebGPU 浏览器打开 [Sponza](http://127.0.0.1:48943/game/) 或 [GPU 数值验证](http://127.0.0.1:48943/game/?verify)。`?verify` 会执行额外的 GPU 读回验证，仅用于检查正确性。

拖动画面可以转动相机。聚焦画面后，方向键可以移动角色。场景中的控制也可以用右侧滑块调整。

## 首次加载、推理和缓存

1. Cocos 先渲染场景。示例预热并采样训练前的渲染帧，未找到有效缓存时自动启动模块 Worker。
2. Worker 根据走廊、石柱和帘布的代理几何计算静态遮挡和三次漫反射，采样灯位作为监督数据，然后训练场景专用的 MLP。直接光和骑士动画在此期间继续更新。
3. 完成后保存 FP32 权重和元数据到 IndexedDB。缓存键包含模型格式、场景代理与探针定义、训练参数。修改教师或权重布局时应更新模型格式版本。相同站点和场景配置再次加载会直接使用缓存。可用「重新训练」复测首次训练。
4. 球灯移动时通过 Cocos WebGPU Compute Pipeline 推理 60 个探针的 RGB。探针结果异步读回后更新场景材质。灯光颜色和强度用于调整同一组探针。角色移动时从当前探针结果重新插值。
5. 模型覆盖静态 Sponza 中央走廊内指定范围的一盏球灯。静态场景一旦改动，需要准备相应训练代理和探针。角色可以接收间接光，角色运动产生的间接遮挡没有进入训练代理。

帧率来自 `Director.EVENT_AFTER_DRAW` 的时间间隔。训练前和模型启用后各采样 2 秒，训练中记录完整的 Worker 运行窗口。该指标反映浏览器提交帧的节奏。保持标签页可见，保留默认相机和灯光与角色巡逻，以便比较。训练窗口较短，建议重复测量并记录帧数、P95 和超过 33.3 ms 的间隔数。

场景材质和网格来自 [Kevin Kayu 的 Sponza Scene](https://sketchfab.com/3d-models/sponza-scene-725bc7dc88b049a5b38bfa718b218909)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用。此示例分区了部分网格并缩放了用于演示的基础色贴图。

## 本机实测

2026-11-30 在 MacBook Air（Apple M5、32 GB）、Chrome 158 的硬件 WebGPU 上运行，画布为 941 × 529。使用一个首次加载和两次手动重训，保持相机和球灯不动，骑士巡逻。FPS 和 P95 列为三次测量范围。

| 阶段 | 平均 FPS | 帧间隔 P95 | 单次采样帧间隔数 |
|---|---:|---:|---:|
| 训练前 | 60.0–60.1 | 18.4–19.0 ms | 119 |
| 训练中 | 60.2 | 17.1–17.4 ms | 57–58 |
| 模型启用后 | 59.9–60.0 | 18.7–18.8 ms | 119 |
| 缓存命中（一次） | 60.0 | 17.4 ms | 119 |

三轮 Worker 往返为 964.0、976.6、968.2 ms，表中采样没有超过 33.3 ms 的帧间隔。训练使用 320 个灯位和 320 轮，权重为 15,336 字节，24 个留出灯位相对于代理漫反射参考的 RGB 相对 L2 误差为 11.72%。重开读缓存耗时 0.2 ms，启动后训练 0 次。画面验证覆盖相机转动、球灯移动和变色、骑士位置和朝向，以及直接光和间接光切换。移动球灯的一次推理与材质更新约 0.5 ms。

这些数据来自桌面短时实验，测试执行期间页面可见且未收到 GPU 校验错误。浏览器帧率受 60 FPS 上限影响，结果没有测出场景达到上限时剩余多少渲染余量。资源加载、引擎启动和等待采样基线的时间均不计入 Worker 耗时。
