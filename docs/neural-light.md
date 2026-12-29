# 实时间接光探针

在 Creator 的「项目设置 → 功能裁剪 → 3D」中按需勾选「几何光照探针」或「神经光照探针」，并启用目标渲染后端。两个组件都把间接光写成球谐系数（SH），供场景网格插值取光。灯光移动、转向或调色时，组件更新运行时光照，保留场景原有的烘焙探针数据。

## 选择组件

| 场景需求 | 使用组件 | 需要准备的内容 |
| --- | --- | --- |
| 根据当前静态几何求解反弹光，调试房间、门洞和遮挡 | [GeometryProbeVolume](../cocos/gi/light-probe/geometry-probe-volume.ts) | 可读取的场景网格和支持的 Worker。可自动布点或保存布局 |
| 为固定场景预训练光照，运行时根据灯光参数推理，或发布到原生平台 | [NeuralProbeVolume](../cocos/gi/light-probe/neural-probe-volume.ts) | 覆盖目标灯种、探针布局和光源范围的模型。组件在编辑器中标为实验功能 |

同一节点上只启用一个组件。同时启用时，几何组件会让出控制权。多个节点的体积重叠时，接收网格按世界包围盒中心选择一个已有光照数据的体积，优先使用「探针优先级」较高的体积，同级优先选较小的体积。

## 准备场景

1. 在场景节点上添加组件，设置「中心」和「尺寸」，让接收物的移动范围落在体积内。两种体积都沿世界坐标轴对齐。几何组件跟随节点平移和世界缩放的绝对值，模型组件仅跟随节点平移。
2. 用「几何采集根节点」限定参与反弹的墙体、地面和遮挡物。留空时扫描整个场景。使用已启用的静态 `MeshRenderer`，勾选 `Bake To Light Probe`，保留 CPU 可读的三角网格数据。
3. [场景采集](../cocos/gi/light-probe/neural-scene.ts)单次上限为 35 万个三角形。静态反弹采集跳过蒙皮、动态网格、形变网格、透明混合和 Alpha Test 材质。移动物体仍可接收间接光。
4. 将参与的点光、球灯、聚光灯或平行光拖入「参与光源」。留空时自动查找，模型组件会先检查旧版球灯字段。启用实时光源，局部灯的照射范围须为正。用「间接光强度」调节反弹光。
5. 设置探针数量（8 至 128）和最大反弹次数（1 至 4）。几何组件可直接点击「启动场景视图预览」。模型组件需先训练或绑定模型。选中节点并勾选「显示探针位置」，检查墙体两侧和通道是否有探针覆盖。

**几何组件**在「探针布局」为空时自动布点。要固定布局，点击「生成探针布局」并保存场景。已保存的有效布局优先于自动布点数量。运行时修改静态网格、材质或体积范围后，调用 `await volume.refresh()` 重新采集。

**模型组件**默认让灯光沿用探针范围。若灯会在窗外移动，可关闭此项，单独设置灯光最小和最大位置，并将窗外参与反弹的几何纳入采集。点光和球灯共用一种模型，聚光灯、平行光各用独立模型。训练前应配置需要的灯种。

## 训练、保存与复用

1. 先保存场景。在模型组件面板点击「训练模型」，等待训练完成后直接保存当前场景。[场景视图保存逻辑](../cocos/gi/light-probe/neural/scene-view-model-asset.ts)将压缩后的模型 `.bin` 导入场景同级的 `NeuralProbeModels/` 并绑定到「模型资产」。另存为会跳过此步骤。
2. 重新打开已保存的场景，检查「模型资产」绑定。将「场景实时预览」设为 0 可查看模型与当前场景的匹配状态。提交场景、引用的资源及对应的 `.meta`。
3. 改动参与采集的几何、材质、探针布局、灯光范围、灯种或反弹次数后，重新训练并保存。若旧模型缺少训练指纹，编辑器无法确认它是否与当前场景一致。

场景视图和 Creator 网页预览保存模型时使用相同的目录规则。例如，`assets/Dungeon/Room.scene` 的模型和场景视图生成的表面缓存默认写入 `assets/Dungeon/NeuralProbeModels/`。移动场景后，下次生成的新内容会跟随场景。若已将某个绑定资产移到自定义目录，后续版本会沿用该目录。

打开旧场景时仍按已有引用加载 JSON 或二进制资产。保存新内容会更新当前组件的绑定，保留原文件和其他组件的引用。只有确认旧资产不再被引用时，才从项目中移除。文件路径不参与训练输入指纹计算，移动资产无需重新训练。

已有绑定模型时，可开启「场景视图自动重训」。编辑停稳后，预览使用内存中的新模型，保存场景时才会更新绑定。「网页预览时自动重训」则在本机 Creator 网页预览启动或重载时检查模型是否过期。通过网页预览写回模型时，如果场景保存失败，编辑器会恢复原绑定，保留已导入的模型供重试。

发布包优先加载[模型资产](../cocos/gi/light-probe/neural/model-asset.ts)。已有模型时保留默认的推理配置即可。未绑定模型且需要在设备上训练时，请在构建方案中勾选「神经探针运行时训练」，并在组件开启「无模型时自动训练」。独立 Web 项目可在模型就绪后调用 `volume.exportModelAsset()`，将返回的数据保存为 JSON 后导入并绑定。

### 复用旧模型和减少包体

旧版数字数组和 Base64 JSON 都能继续用。要减小已有模型的体积，在引擎根目录运行以下命令，无需重新训练。

```sh
node scripts/pack-neural-probe-model.cjs "/path/to/project/assets/Room.json"
```

脚本会在同目录新建 `Room.bin`，保留原文件和原绑定，遇到同名文件会停止。在 Creator 把新文件拖入「模型资产」并保存场景。若两个文件都在 `resources` 或其他强制打包目录，确认其他引用后将未使用的旧文件移出打包目录。表面缓存也使用 `.bin` 后缀，需单独绑定到「表面缓存」。

[二进制格式](../cocos/gi/light-probe/neural/model-binary.ts)保留全部 Float32 位。相同的局部传输数据由点光和聚光共用，每列重复的权重用字典索引表示，无收益的列直接存原值。加载时校验并还原，后续推理沿用原来的数组。磁盘减小的比例不等于运行时内存减少的比例。

脚本可以通过 `volume.modelFile` 读取或替换实际的 `BufferAsset` 或 `JsonAsset`。旧接口 `volume.modelAsset` 仍接受 `JsonAsset` 或 `null`。二进制模型的 `volume.modelAsset.json` 会在首次读取时生成兼容快照，避免在游戏中为检查绑定而生成它。需要更新模型时请替换实际资产，修改快照不会写回二进制文件。

| 数据 | 用途 | 使用方式 |
| --- | --- | --- |
| 浏览器训练缓存 | 复用本地训练结果和样本 | IndexedDB 按输入和训练配置匹配。发布时仍需随场景交付模型 |
| 表面缓存 | 复用静态遮挡结构和匹配的反弹路径 | 在模型组件开启「保存时更新表面缓存」并保存场景。两种组件都可绑定生成的 `.bin`，用「使用表面缓存」切换 |
| 接收面可见性缓存 | 复用接收面到探针的遮挡查询 | 单独绑定匹配几何和探针布局的缓存。支持增量准备的接收器会尝试使用，未命中时重新计算 |

「模型遮挡」用静态几何过滤接收物可见的探针，减少隔墙串光。它可以独立切换，无需重训。使用预训练模型时，启用此项仍可能触发几何采集和 Worker。

## 点光源直射阴影

1. 在项目的功能裁剪中选中「3D → 点光源阴影」。发布包默认关闭该模块。
2. 在需要投影的 `PointLight` 上勾选「点光源阴影」，或设置 `light.shadowEnabled = true`。灯光开关也默认关闭。光照探针、神经模型和训练均可省略。
3. 设置静态不透明网格的「投射阴影」和接收网格的「接收阴影」。可用 Standard 材质验证。自定义材质还需使用支持点光阴影的直射光路径，仅声明接收间接光并不会接入直射阴影。

当前支持有 Worker 的 WebGL 2 和 WebGPU 环境。首次计算时采集静态投影物，移动灯时更新深度图，改动投影物后需重新开关灯的阴影以重新采集。每次绘制最多使用一张 64 × 64 深度图，优先使用覆盖接收物中心的最小指定区域，同等条件下选择最近的灯。动态合批和实例化接收不在支持范围内。低分辨率会影响阴影边缘。

已有脚本仍可用 `prepareGeometryPointShadowField` 指定采集根节点和接收范围，调用方负责更新 `setLight()` 和释放 `dispose()`。旧场景的 `geometryPointShadows` 仍在原几何引导路径生效。**这两种旧用法发布时也要选中点光源阴影模块**。模块裁掉时手动接口返回 `null`。同一盏灯只选择一种管理方式。

## 平台与构建

几何探针、神经探针和运行时训练默认关闭。前两项依赖原有的「光照探针」，训练依赖神经探针。从之前的开发版升级时，请为用到这些组件的每个构建方案重新选择模块并重建引擎。用 CLI 指定模块列表时，在 `includeModules` 中添加对应的模块名。

| 使用的功能 | 需要的模块 |
| --- | --- |
| 仅使用烘焙探针 `LightProbeGroup` | `light-probe` |
| `GeometryProbeVolume` | `geometry-probes` |
| `PointLight.shadowEnabled` 或 `prepareGeometryPointShadowField` | `point-light-shadow`，只依赖 3D |
| `NeuralProbeVolume` 或 `NeuralPlanarMirror` | `neural-probes` |
| 已绑定模型，只需推理、模型遮挡及缓存读取 | 在 `neural-probes` 基础上加选「神经探针精简构建」`neural-probe-inference-only` |
| 需要在发布包中训练、重训或补样 | 在 `neural-probes` 基础上加选 `neural-probe-training` |
| 在同一项目中切换两个组件 | 同时选中 `geometry-probes` 和 `neural-probes` |

编辑器和预览仍支持训练。发布包按模块列表裁剪，绑定模型或切换组件上的自动训练选项不会更改模块列表。只启用推理时，引擎直接读取绑定资产，不读写训练样本缓存，仍支持模型遮挡和表面缓存。旧项目若依赖首次启动自动训练，请在发布前加选训练模块。

单选 `neural-probes` 会保留旧场景的几何引导和运行时表面缓存烘焙。确认所有体积都绑定了模型，且无需 `geometryGuidedIndirect` 或运行时 `bakeSurfaceCache()` 时，才加选精简构建。精简版仍可在灯移动时更新 SH，也能按静态几何筛选可见探针。旧场景若仍请求几何引导，精简版会提示并使用绑定模型，运行时烘焙表面缓存会返回失败。需要表面缓存时请先在编辑器内烘焙并保存。

同时选中 `geometry-probes` 或 `neural-probe-training` 会自动保留完整求解器。模型 JSON 属于项目资源，需随场景发布，计算引擎包体时应单独统计。

OpenHarmony 的保留类型构建仍需要控制器引用的原始类和接口，不使用 JS 版的求解器替换。JSB 发布包不携带内嵌的 Web Worker 脚本。保留类型时，产物里有几何求解器的 TS 文件并不意味着它正在运行。

如果使用的 ccbuild 在 `preserveType` 模式下没有合并功能开关（例如 2.3.24），构建工具需在调用 `buildEngine` 前设置 `flags = { ...query.getOverriddenConstantsOfFeatures(features), ...flags }`，保留调用方指定的值。可在生成的 `__virtual__/internal_constants.ts` 中检查。只选择神经探针和精简推理时，`USE_RUNTIME_PROBES`、`STRIP_PROBE_SOLVER` 和 `PROBE_INFERENCE_ONLY` 应同时为 `true`。

验证裁剪时请检查正式构建产物。`ccbuild` 的全功能构建会选中所有模块，包含运行时训练。微信小游戏的独立 Worker 文件还需单独计入交付体积。

- **Web** 的几何求解和训练需要 Worker，内容安全策略应允许 Blob Worker。WebGL 1 和 WebGL 2 使用 CPU 推理。WebGPU 下，局部传输模型仍用 CPU，全连接模型可使用计算着色器，失败时回退到 CPU。
- **微信小游戏** 的点光源阴影、几何求解、模型遮挡和运行时训练需要打包对应版本的 Worker。组件的 `workerScriptPath` 默认是 `workers/neural-probe.js`。若工程已有 Worker 目录，按 `game.json` 的实际配置修改路径。使用 Worker 分包时先加载分包。多个组件共用微信 Worker 时，训练分片执行，优先处理主探针的一跳更新。共享求解请求排队超时后会保留上次有效光照并重试，实际 Worker 故障仍走原来的回退流程。
- **其他小游戏和 Runtime 平台**不能沿用微信的几何 Worker 路径。优先绑定预训练模型，并在目标平台验证所用渲染后端和 Worker 能力。
- **原生 JSB** 需要预先绑定模型并使用匹配的 TS 和原生引擎。CPU 推理结果通过 [JSB 绑定](../cocos/gi/light-probe/light-probe.jsb.ts)写入运行时 SH。此路径不提供几何 Worker 求解或训练。

在引擎根目录运行[打包脚本](../scripts/build-neural-probe-worker.cjs)。将 `<构建目录>` 替换为包含 `game.json` 的小游戏输出目录。第一条命令写入 Worker，第二条检查注册和文件内容。

```sh
node scripts/build-neural-probe-worker.cjs --minigame "<构建目录>"
node scripts/build-neural-probe-worker.cjs --minigame "<构建目录>" --check
```

脚本会从小游戏构建产物 `cocos-js/cc.js` 开始检查引擎分块，按需打入点光阴影、遮挡、几何求解和训练代码。找不到本地引擎或检测到引擎插件时默认保留训练版。自定义目录结构可用 `--occlusion-only` 指定遮挡版，`--runtime-only` 指定包含几何求解的运行时版，或用 `--with-training` 指定训练版。重新裁剪后请重新生成 Worker，并使用相同参数执行 `--check`。

## 自定义材质

`builtin-standard` 和 `legacy/standard` 默认参与。自定义材质分别声明[采集和接收能力](../cocos/gi/light-probe/receivers/material.ts)。

- **参与反弹采集**时，在首个 Pass 中将 `USE_NEURAL_PROBE_TRAINING` 设为布尔值 `true`，提供与 Standard 语义一致的 `albedo`、`albedoScaleAndCutoff` 和 `pbrParams`。
- **接收光照**时，材质至少有一个 Pass 将 `USE_NEURAL_PROBE_RECEIVER` 设为布尔值 `true`。在着色器的 `CC_USE_LIGHT_PROBE` 分支接入 [SH 声明](../editor/assets/chunks/legacy/sh-fs.chunk)，向 `SHEvaluate(normalWS, positionWS)` 传入世界空间法线和位置。可参照 [Standard 的用法](../editor/assets/chunks/lighting-models/model-functions/standard-common.chunk)。
- 同一网格的所有子网格材质都要支持接收。若看不到变化，先检查 Lightmap、动态合批和实例化设置。使用模型组件时，还可在 Creator 网页预览打开「显示探针诊断」，指定「诊断接收节点」查看所选体积。

## 分支与旧工程迁移

`neural-light` 提供上述两条独立的求解路径。需要复现模型预测混合修正、WebGPU 驻留缓冲区直传或独立网页原型时，使用 `neural-light-experiments` 分支。切换分支后应同步引擎和小游戏 Worker。

- 旧场景的 `geometryGuidedIndirect = true` 会沿用模型中的探针布局，由几何 Worker 求解，不再混入模型预测。几何路径不可用时回退到模型。新场景直接选用几何组件，或用模型组件配合「模型遮挡」。
- 旧脚本仍可请求 `experimentalGeometryBackend = 'webgpu-resident'`。本分支实际使用几何 Worker，可在几何组件的 `runtimeState.backend` 和 `runtimeState.backendReason` 中确认。此变化只涉及几何求解，仍可使用 WebGPU 渲染和全连接模型推理。
