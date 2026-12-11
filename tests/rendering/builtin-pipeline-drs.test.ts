/**
 * 内置渲染管线：DRS 闸门。
 *
 * 不清色的相机（只清深度 / 只清模板）是在已有窗口内容上叠加——2D 背景、UI，或透明画布后面的
 * 页面——而 DRS 的收尾合成 pass 会以 `LoadOp.CLEAR` 清整窗，缩放它就会把已经画好的内容擦掉。
 * 所以这类相机必须按原生分辨率渲染，哪怕窗口里只有它一台。
 *
 * 只 stub 了被 feature 裁剪掉的 `cc.rendering`（builder 逻辑是仓库里的原代码）。
 */

jest.mock('cc/env', () => ({ DEBUG: true, EDITOR: false }), { virtual: true });

jest.mock('cc', () => {
    const base = jest.requireActual('../../exports/base');
    const rendering: any = {
        QueueHint: { NONE: 0, OPAQUE: 1, BLEND: 2, DEPTH_STENCIL: 3 },
        SceneFlags: {},
        ResourceFlags: {},
        ResourceResidency: {},
        // 模块求值时注册 builder：把它挂到 globalThis，供用例直接驱动 _setupBuiltinCameraConfigs。
        setCustomPipeline: (_name: string, builder: unknown): void => {
            (globalThis as any).__drsPipelineBuilder = builder;
        },
    };
    return { ...base, rendering, pipeline: (base as any).pipeline ?? {} };
}, { virtual: true });

import { ClearFlagBit } from '../../cocos/gfx/base/define';
import { Layers } from '../../cocos/scene-graph/layers';
import { CameraUsage } from '../../cocos/render-scene/scene/camera';
import { CameraConfigs } from '../../editor/assets/default_renderpipeline/builtin-pipeline';

const makeCamera = (over: Record<string, unknown> = {}): any => ({
    window: {
        width: 1280,
        height: 720,
        colorName: 'WindowColor',
        depthStencilName: 'SceneDepth',
        renderWindowId: 0,
        swapchain: {},
    },
    cameraUsage: CameraUsage.GAME,
    visibility: Layers.Enum.DEFAULT,
    clearFlag: ClearFlagBit.DEPTH,
    viewport: { x: 0, y: 0, width: 1, height: 1 },
    ...over,
});

/** 走一遍真正的 `_setupBuiltinCameraConfigs`，返回它解析出的相机配置。 */
const resolveConfigs = (camera: any, runtimeScale: number): CameraConfigs => {
    const builder = (globalThis as any).__drsPipelineBuilder;
    expect(builder).toBeTruthy();
    const configs = new CameraConfigs();
    builder._setupBuiltinCameraConfigs(
        { shadingScale: runtimeScale, profiler: false },
        camera,
        { useFloatOutput: false },
        configs,
    );
    return configs;
};

describe('内置管线 · DRS 闸门', () => {
    test('只清深度的 3D 相机：按原生分辨率渲染', () => {
        const configs = resolveConfigs(makeCamera({ clearFlag: ClearFlagBit.DEPTH }), 0.7);

        expect(configs.enableShadingScale).toBe(false);
        expect(configs.shadingScale).toBe(1.0);
        expect(configs.width).toBe(1280);
        expect(configs.height).toBe(720);
    });

    test('清色的 3D 相机：仍然正常降分辨率', () => {
        const configs = resolveConfigs(
            makeCamera({ clearFlag: ClearFlagBit.COLOR | ClearFlagBit.DEPTH }), 0.7,
        );

        expect(configs.enableShadingScale).toBe(true);
        expect(configs.shadingScale).toBeCloseTo(0.7);
        expect(configs.width).toBe(Math.floor(1280 * 0.7));
    });

    test('天空盒清色（ClearFlag.SKYBOX = 14，默认 3D 场景模板）：仍然正常降分辨率', () => {
        // 与温控守卫必须同源：SKYBOX 位（ClearFlagBit.STENCIL << 1）也算"会清色"。
        const configs = resolveConfigs(
            makeCamera({ clearFlag: (ClearFlagBit.STENCIL << 1) | ClearFlagBit.DEPTH_STENCIL }), 0.7,
        );

        expect(configs.enableShadingScale).toBe(true);
        expect(configs.shadingScale).toBeCloseTo(0.7);
    });

    test('完全不清屏（clearFlag = NONE）同样按原生分辨率渲染', () => {
        const configs = resolveConfigs(makeCamera({ clearFlag: ClearFlagBit.NONE }), 0.7);

        expect(configs.enableShadingScale).toBe(false);
    });

    test('非完整管线相机（UI / Canvas）本来就不降分辨率', () => {
        const configs = resolveConfigs(makeCamera({ visibility: Layers.Enum.UI_2D }), 0.7);

        expect(configs.enableShadingScale).toBe(false);
    });
});
