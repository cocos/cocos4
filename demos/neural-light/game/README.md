# Cocos 场景神经光照探针

示例在 Sponza 和 Corridor 中使用同一个 `NeuralProbeVolume`。引擎组件从已加载场景采集网格和材质，在 Worker 里生成遮挡和传光代理、布点并拟合间接光模型。场景文件只负责画面和交互，组件可用于其他满足输入条件的场景。

## 运行

从 Cocos4 仓库根目录执行。需要 Node.js 18+、Python 3、Cocos4 构建依赖和 WebGPU 工具链。Pillow 用于把贴图缩小到 512 px 以内。下面的测试工程路径采用位于用户目录下的 checkout，也可用打包脚本的 `--assets` 指定。

```sh
npm ci
npm run update:native-external
node demos/neural-light/game/build.cjs
python3 demos/neural-light/game/assets/pack-sponza.py
python3 demos/neural-light/game/assets/pack-corridor.py
python3 -m http.server 48945 --bind 127.0.0.1 --directory demos/neural-light
```

Corridor 打包依赖 Creator 自带的 `FBX-glTF-conv`。脚本默认查找本机 Creator 3.8.6 的 macOS 路径，可通过 `--fbx-converter` 指定其他位置。生成的场景数据位于 `assets/generated/`，由运行者本地生成。

- [Sponza](http://127.0.0.1:48945/game/?scene=sponza) 使用测试工程 Sponza 的建筑网格和基础色贴图。资产按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用，来源是 [Kevin Kayu 的 Sponza Scene](https://sketchfab.com/3d-models/sponza-scene-725bc7dc88b049a5b38bfa718b218909)。
- [Corridor](http://127.0.0.1:48945/game/?scene=corridor) 使用测试工程 `assets/cases/reflection-probe/reflection-probe2.scene` 引用的 `Corridor_FOR_Sf.fbx`、贴图和实际场景里的世界变换。示例用 Web 运行时代码重建渲染对象，采用原相机位置及朝向并调整俯仰，加入了可移动灯、骑士和材质球。这两个 Web 验证页面都从本地测试工程资产生成。

## 在项目场景中使用

1. 使用此分支的 Cocos4 引擎，启用光照探针功能，并保留目标渲染后端的模块。探针读取引擎选定的后端，WebGPU 使用计算着色器推理，WebGL1 和 WebGL2 由 CPU 使用同一个模型输出 SH。训练流程和 IndexedDB 缓存格式相同。上面的独立示例构建使用 WebGPU。
2. 给场景节点添加 `NeuralProbeVolume`，设置相对节点平移的轴对齐体积 `minPosition`、`maxPosition` 和 `probeCount`。在 Creator 场景编辑器选中该节点时，青色线框显示探针覆盖范围。关闭 **Use Probe Bounds For Light** 后，橙色线框显示独立的局部灯位训练范围。把参与间接光的 `PointLight`、`SphereLight`、`SpotLight` 或 `DirectionalLight` 拖进 **Lights** 列表。空列表依次使用旧 `light` 字段或训练启动时找到的受支持光源。
3. 正常加载并运行场景。组件在首帧之后启动。默认扫描场景的静态 `MeshRenderer`，可用已有的 `Bake To Light Probe` 排除物体，或用 `sourceRoot` 限制扫描区域。
4. 采集器从可读的三角网格中提取世界空间三角形，按子网格解析实际 `builtin-standard` 材质。可读纹理采用代表性颜色和金属度，训练使用近似漫反射率。主线程分段采集，Worker 建立保留几何孔洞的三角形 BVH，再用数量受控的面片估算多次漫反射。
5. Worker 试算一组灯位以优化探针分布，对固定探针生成方向性 SH 标签。点光和球灯共用位置模型。聚光灯模型额外接收方向、锥角和软边，平行光模型只接收方向。不同模型共享探针位置，并按场景输入、训练配置和模型类型分别缓存到 IndexedDB。运行时显式加入新的灯种时，组件准备该灯种的模型。
6. 组件复用 Cocos `LightProbesData` 的四面体和 SH 插值。运行时按模型批量计算有变化的灯位或方向，再用每盏灯的线性颜色和强度缩放其 SH 并求和。禁用一盏灯会撤销该灯的贡献。有效体积内的兼容网格自动接收。禁用组件时释放运行时光照域，已有的烘焙探针数据可以继续使用。

同一场景可以放多个体积。每个接收端按模型包围盒中心选择一个已有 SH 的体积。重叠时先按 **Probe Priority** 选，数值相同时选更小的体积，大小也相同时按组件 UUID 确定顺序。没有匹配体积时使用原有探针路径。一个体积中的多盏灯会叠加，多个体积之间采用选择规则。可用 **Show Probe Diagnostics** 在 Creator 浏览器预览显示该体积当前使用的模型、贡献灯光和接收网格。设置 **Probe Diagnostic Receiver** 可查看某个角色或物体实际选中的体积。

场景采集覆盖静态不透明标准材质网格，要求网格可由 CPU 读取，单次采集上限 35 万三角形。动态物体可以接收光照。`sourceRoot` 可指定参与训练的几何，透明、Alpha Test、任意自定义材质和动态遮挡需要其他代理规则。Lightmap 或实例化模型保留原有路径。间接高光使用低频 SH，适合粗糙反射。

局部灯中心离开训练范围时，组件撤销该灯的神经间接光。训练范围应覆盖需要重光照的灯位。要表现经过门窗的室外间接光，应把对应室外灯位和遮挡几何纳入训练。局部灯的训练使用固定软化距离衰减。灯的尺寸和正值 `range` 仍用于 Cocos 直接光路径。聚光的窄锥和接近遮挡边界的角度需要验证拟合精度。

## Creator 自动保存与发布预训练模型

使用已集成神经探针扩展的 Creator 打开工程，保存场景，再启动本机浏览器预览。训练期间保持对应场景打开。扩展在 `assets/NeuralProbeModels/` 下导入训练完成的模型 JSON，设置该 `NeuralProbeVolume` 的 **Probe Model Asset** 并保存场景。Inspector 提供模型状态，可检查绑定的模型是否仍与场景匹配。使用「重新训练并保存」可更新模型。训练产物按内容保存，旧模型继续可供已有引用使用。提交场景和生成的资源（含 `.meta`），构建会通过场景引用收集模型。

Creator 的发行构建在打包 `app.asar` 和签名前，将扩展放入编辑器的 `modules/engine-extensions/extensions/neural-probe-model`。从引擎根目录执行以下命令，参数指向 Creator 发行流水线中已准备好的 `app` 目录。

```bash
node scripts/stage-creator-neural-probe-extension.cjs /path/to/creator/app
```

未集成扩展的开发版 Creator 可以把 [扩展源码](../../../editor/extensions/neural-probe-model)复制到工程的 `extensions/neural-probe-model/`。使用已集成的版本时，可以移除之前手动安装的同名工程扩展。

独立 Web 页面也可以通过 `volume.exportModelAsset()` 取得模型数据，序列化为 JSON。导入 Creator 后，可将该 `JsonAsset` 赋给组件的 **Probe Model Asset**。

已配置资源时，游戏包直接校验并加载权重、探针点位和灯位范围，跳过场景采集、IndexedDB 和训练 Worker。关闭 **Auto Train** 时也可以走这条路径。Creator 预览额外比较当前训练输入的指纹。静态几何、参与训练的材质属性或训练范围变化后，过期模型停止在预览里供光，并显示 **Retrain and Save**。没有指纹的早期模型仍可加载，预览会显示未验证提示。灯和角色的运行时移动可以继续使用同一份模型。

`retrain()` 可以显式重新训练并导出新版本。发布到微信或抖音前需要验证目标构建和真机的材质、资源加载以及渲染后端。

Creator 3.8.8 和 PinK 的构建预检仅面向带神经探针能力的 Cocos 4 引擎。预检直接读取参与构建的已保存场景和模型，记录绑定、引用、格式和明确保存的探针数量问题。无法取得运行时场景指纹时保留未验证状态。校验服务不可用时跳过预检，构建继续使用原有资源和流程。

### 自动重训与平面镜

- **Auto Retrain on Edit** 默认关闭。开启后，本机 Creator 浏览器预览打开或自动刷新时会等待编辑稳定，检查已绑定模型的训练指纹。指纹变化后优先使用当前输入的缓存。缓存未命中时启动 Worker，并通过 Creator 保存模型。早期没有指纹的模型仍支持手动重新训练并保存。发布包继续使用预训练资产。
- **NeuralPlanarMirror** 默认关闭。在镜面节点上添加组件，令本地 +Y 朝向反射面外侧，指定源相机和接收网格。接收网格使用支持平面反射的低粗糙度 Standard 材质。需要出现在镜中的场景网格沿用 `Bake To Reflection Probe` 设置。打开 **Enable Reflection** 后，WebGL2 和 WebGPU 通过现有反射管线渲染一层平面镜，使用半分辨率并限制最长边为 720 像素。其他 Web 后端会跳过镜面。关闭时释放新增资源并恢复接收网格的设置。

关闭 **Auto Train** 且未绑定模型时，组件保持空闲。可在浏览器预览显式调用 `retrain()`。多个体积可使用同一个 Worker 文件，小游戏运行时会按顺序启动训练任务。

### Creator 场景视图

绑定 **Probe Model Asset** 后，在 `NeuralProbeVolume` 面板点击「启动场景视图预览」，或将 **Editor Realtime Preview** 设为 `1`。保存场景或 Prefab 后，开关随组件保存。Scene View 将 CPU 推理限频为 15 Hz，只使用绑定模型。移动灯或接收物可以检查间接光。训练仍通过浏览器预览完成。

将 **Editor Realtime Preview** 设为 `0` 即停止更新并清除临时探针场。若编辑器已经完全无响应，关闭该工程后可在文本编辑器中把目标 `cc.NeuralProbeVolume` 的 `_editorPreview` 改为 `0`，然后从 Dashboard 重新打开。省略该字段时默认关闭。

## 原生平台使用预训练模型

在 Creator 浏览器预览完成训练并绑定 **Probe Model Asset** 后，用此分支的 TS 引擎和重新编译的匹配原生引擎构建应用。保留 `light-probe` 模块及场景对模型资源的引用。原生应用启动后从 `JsonAsset` 读取探针位置和权重，在 CPU 推理，通过 JSB 更新 C++ 场景的运行时探针 SH。角色站在体积内时，灯光变化会触发 SH 刷新。关闭体积后，符合烘焙探针条件的物体恢复使用场景烘焙数据。

原生运行路径使用已绑定模型。需要更新模型时，在 Creator 浏览器预览中重新训练并保存，再构建应用。

## 小游戏运行时训练

需要在小游戏内训练时，在构建后生成独立 Worker 文件。以下命令使用引擎根目录的脚本，参数指向包含 `game.json` 的小游戏构建目录。

```bash
node scripts/build-neural-probe-worker.cjs --minigame /path/to/mini-game-build
```

默认生成 `workers/neural-probe.js`，并在 `game.json` 中声明 Worker 目录。工程已有 Worker 目录时，将 **Mini-game Training Worker Script**（`workerScriptPath`）设为对应目录下的 `neural-probe.js`，再构建并运行命令。若 Worker 位于微信分包，先按微信平台要求加载该 Worker 分包，再启动训练。组件通过 `pal/worker` 加载这个文件。随游戏交付预训练模型时，正常加载模型的路径会跳过 Worker。

## 验证方法

- 在普通页面首次进入各场景，记录「组件总耗时」「页面到 GI」及「训练中」的 FPS、P95 和最长帧间隔。Worker 行包含生成代理、布点、样本生成和网络拟合。
- 展开「查看实际布点」。刷新同一页面，观察同场景缓存命中。改体积或探针数后可重新训练。
- 打开场景链接并追加 `&verify`，可查看 CPU、GPU 数值一致性。停止巡逻，在「仅间接漫反射」模式移动灯光。骑士当前位置应该相同，`#verify-state` 里的数据版本和实际渲染 SH 应更新。
- 选「仅间接高光」可以观察金属球。两张示例地图各使用一份独立的缓存。

对 Worker 源码做修改后，从引擎根执行 `node scripts/build-neural-probe-worker.cjs`。引擎打包使用这个生成的 Worker 源码字符串，所以同一个组件可用于不同的 Web 模块格式或部署路径。Web 的 CSP 需要允许 Blob Worker。独立示例构建和 `node --test tests/scripts/neural-probe-worker.test.cjs` 会校验生成内容。

另外在独立的 Creator 3.8.8 Corridor 工程中通过「浏览器预览」验证了这个组件。该工程选择本分支为自定义 TS 引擎，启用 `gfx-webgpu` 和 `light-probe`，使用 Creator 导入的 `legacy/standard` 材质。浏览器中确认了自动训练、缓存命中和实际画面中的灯位响应。Creator 正式发布构建及原生端需要分别验收。

## 本机实测

Apple M5，Chrome 158，WebGPU，画布 941 × 529，游戏目标 60 FPS。两个场景均使用 24 个探针和 384 个传光面片。使用全新浏览器配置进入场景，再重开同一场景验证 IndexedDB。帧间隔按游戏绘制事件统计。

| 场景 | 参与训练的源三角形 | 页面启动到首帧 | 页面启动到首次间接光 | 组件首帧后到就绪 | Worker 训练 | 训练期间 FPS | 训练期间 P95 帧间隔 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sponza | 227,326 | 3.31 秒 | 6.93 秒 | 3.58 秒 | 2.72 秒 | 59.7 | 18.0 ms |
| Corridor | 125,571 | 1.76 秒 | 5.34 秒 | 3.58 秒 | 3.21 秒 | 59.4 | 18.2 ms |

Worker 训练含代理生成、布点、标签生成与拟合。此前的主线程几何采集及此后的首次启用单独计时。首次启用分别耗时 307.4 ms 和 175.2 ms，包含首次推理和场景接收端切换。这两个数值是阶段总耗时。Worker 训练期间最长帧间隔分别为 30.5 ms 和 29.7 ms。

重开后两张地图分别在组件启动后的 459.3 ms 和 188.5 ms 恢复间接光，均跳过训练。重开仍会扫描场景，用采集数据计算缓存键。关闭骑士巡逻并移动灯，两张地图上骑士的模型中心保持固定，Cocos 渲染缓冲中的 SH 均随灯位更新。CPU 和 WebGPU 对各场景的 1,944 个推理输出进行对照，最大误差分别为 3.09e−9 和 4.96e−11。
