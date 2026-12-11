# Neural Light

Cocos4 WebGPU 的实时神经重光照示例。可拖动 Cornell Box 内的球灯，调整深度、颜色、半径和亮度，比较直接光、神经间接光与合成画面。示例在独立页面中直接使用 Cocos4 GFX WebGPU 后端。

[Sponza 与 Corridor 的通用探针验证](./game/README.md) 使用同一个 Cocos 组件自动采集场景网格和材质、生成代理、布点、训练与缓存。

## 运行

在 Cocos4 仓库根目录执行。使用 Node.js 18 或更新版本，先按仓库说明安装引擎依赖。如果缺少 WebGPU 工具链，使用引擎自带脚本下载。

```sh
npm ci
npm run update:native-external
node demos/neural-light/build-engine.cjs
python3 -m http.server 48943 --bind 127.0.0.1 --directory demos/neural-light
```

用支持 WebGPU 的浏览器打开 [本地演示](http://127.0.0.1:48943/)。构建产物位于 `demos/neural-light/dist/engine`。模型权重随仓库交付，运行时从同一站点加载。

- [`?verify`](http://127.0.0.1:48943/?verify) 读回着色器计算的 96 个模型输出，和 CPU 参考值比较。
- [`?benchmark`](http://127.0.0.1:48943/?benchmark) 在预热后取 24 轮样本，分别报告推理、显示、整帧 P50 和 P95。数值包含浏览器提交、排队与等待完成的耗时。

## 模型和运行时

1. 训练器在 Cornell Box 上建立 960 个表面块，计算块之间的可见性和五次漫反射。以 1,280 个灯位的间接漫反射作为监督标签，训练 `3 → 32 → 32 → 2880` 的 MLP。
2. 浏览器加载 384,896 字节的 FP32 权重，通过 Cocos 的 GFX Buffer 上传到 GPU。
3. 球灯的位置变化后，Cocos 配置 Compute Pipeline 并派发计算，对每个表面块预测 RGB 间接光。纯颜色、亮度和显示模式的变化可复用上一次推理。
4. Cocos Render Pass 读取同一块 GPU Buffer，插值间接光，合成球灯直接光和软阴影。日常渲染中数据留在 GPU，诊断页面才读回结果。

示例包含固定相机、静态几何和一个球灯。训练数据使用点光源中心，球灯半径用于直接光软阴影和灯体外观，间接光使用球心近似。模型随场景训练，改动几何或墙面反射率后需要用新的场景重新生成训练数据。

## 重训

在 macOS 上使用系统的 Accelerate 框架，从 Cocos4 仓库根目录执行。

```sh
c++ -std=c++17 -O3 -framework Accelerate demos/neural-light/train_model.cpp -o /tmp/neural-light-train
/tmp/neural-light-train demos/neural-light
```

训练器生成 `model.bin` 和 `model.json`。当前权重在 64 个独立灯位上相对于 radiosity 教师的线性 RGB RMSE 为 0.004588，相对 L2 误差为 5.57%。场景、训练器和权重均为本示例生成。交互目标参考 [Relight](https://relight.harrison-martin.com/)。
