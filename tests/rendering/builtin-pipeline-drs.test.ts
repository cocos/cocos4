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
        SceneFlags: jest.requireActual('../../cocos/rendering/custom/types').SceneFlags,
        ResourceFlags: {},
        ResourceResidency: {},
        // 模块求值时注册 builder，供用例直接驱动相机配置流程。
        setCustomPipeline: (_name: string, builder: unknown): void => {
            (globalThis as any).__drsPipelineBuilder = builder;
        },
    };
    return { ...base, rendering, pipeline: { supportsR32FloatTexture: () => false } };
}, { virtual: true });

import { SceneFlags } from '../../cocos/rendering/custom/types';
import { API, ClearFlagBit, Format } from '../../cocos/gfx/base/define';
import { Layers } from '../../cocos/scene-graph/layers';
import { CameraUsage } from '../../cocos/render-scene/scene/camera';
import { CameraConfigs, PipelineConfigs } from '../../editor/assets/default_renderpipeline/builtin-pipeline';
import { makePipelineSettings } from '../../editor/assets/default_renderpipeline/builtin-pipeline-types';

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

const resolveConfigs = (camera: any, runtimeScale: number, useFloatOutput = false): CameraConfigs => {
    const builder = (globalThis as any).__drsPipelineBuilder;
    expect(builder).toBeTruthy();
    const configs = new CameraConfigs();
    const pipelineConfigs = new PipelineConfigs();
    pipelineConfigs.useFloatOutput = useFloatOutput;
    builder._setupCameraConfigs(
        { shadingScale: runtimeScale, profiler: false },
        camera,
        pipelineConfigs,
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
        expect(configs.scaleUIWithScene).toBe(false);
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

    test('全局动态分辨率不会单独让 UI 相机进入完整管线', () => {
        const configs = resolveConfigs(makeCamera({
            visibility: Layers.Enum.UI_2D,
            clearFlag: ClearFlagBit.ALL,
        }), 0.7);

        expect(configs.enableFullPipeline).toBe(false);
        expect(configs.enableShadingScale).toBe(false);
    });

    test.each([
        { enableShadingScale: false, shadingScale: 0.5 },
        { enableShadingScale: true, shadingScale: 1.0 },
    ])('UI 相机未请求实际缩放时保持简单管线 %o', (settings) => {
        const configs = resolveConfigs(makeCamera({
            visibility: Layers.Enum.UI_2D,
            clearFlag: ClearFlagBit.ALL,
            pipelineSettings: { ...makePipelineSettings(), ...settings },
        }), 0.7);

        expect(configs.enableFullPipeline).toBe(false);
        expect(configs.scaleUIWithScene).toBe(false);
        expect(configs.shadingScale).toBe(1.0);
    });

    test.each([Layers.Enum.UI_2D, Layers.Enum.UI_2D | Layers.Enum.DEFAULT])(
        '清色的 2D 相机显式开启缩放后，UI 随场景绘制到半分辨率目标 (visibility=%i)', (visibility) => {
            const configs = resolveConfigs(makeCamera({
                visibility,
                clearFlag: ClearFlagBit.ALL,
                pipelineSettings: { ...makePipelineSettings(), enableShadingScale: true, shadingScale: 0.5 },
            }), 1.0);

            expect(configs.enableFullPipeline).toBe(true);
            expect(configs.scaleUIWithScene).toBe(true);
            expect([configs.width, configs.height]).toEqual([640, 360]);
        },
    );

    test('显式缩放的 2D 相机沿用运行时倍率优先的规则', () => {
        const configs = resolveConfigs(makeCamera({
            visibility: Layers.Enum.UI_2D,
            clearFlag: ClearFlagBit.ALL,
            pipelineSettings: { ...makePipelineSettings(), enableShadingScale: true, shadingScale: 0.5 },
        }), 0.75);

        expect(configs.scaleUIWithScene).toBe(true);
        expect([configs.width, configs.height]).toEqual([960, 540]);
    });

    test('开启浮点输出时，只清深度和模板的 UI 叠加相机仍使用简单管线', () => {
        const configs = resolveConfigs(makeCamera({
            visibility: Layers.Enum.UI_2D | Layers.Enum.UI_3D,
            clearFlag: ClearFlagBit.DEPTH_STENCIL,
            pipelineSettings: { ...makePipelineSettings(), enableShadingScale: true, shadingScale: 0.5 },
        }), 1.0, true);

        expect(configs.enableFullPipeline).toBe(false);
        expect(configs.enableHDR).toBe(false);
        expect(configs.enableShadingScale).toBe(false);
    });
});

// 直接运行 Builtin 构图，区分资源注册尺寸和 pass 请求尺寸。
function makePipeline (floatOutput = false) {
    const builder = (globalThis as any).__drsPipelineBuilder;
    const targets = new Map<string, { width: number; height: number; format: Format }>();
    const register = jest.fn((name: string, format: Format, width: number, height: number) => {
        targets.set(name, { width, height, format });
    });
    const passes: Array<{
        width: number; height: number; layout: string; color?: string; depth?: string;
        input?: string; ui?: any; quad?: number; viewport?: Record<string, number>;
    }> = [];
    const ppl = {
        device: { gfxAPI: API.WEBGL2, capabilities: { screenSpaceSignY: 1, clipSpaceSignY: 1 }, getFormatFeatures: () => 0 },
        getMacroBool: (key: string) => key === 'CC_USE_FLOAT_OUTPUT' && floatOutput,
        pipelineSceneData: { shadows: { enabled: false, size: { x: 512, y: 512 } }, postSettings: { toneMappingType: 1 } },
        shadingScale: 1,
        setVec4 () {},
        addRenderWindow: register,
        addDepthStencil: register,
        addRenderTarget: register,
        addRenderPass (width: number, height: number, layout: string) {
            const pass: typeof passes[number] = { width, height, layout };
            passes.push(pass);
            return {
                setViewport (vp: Record<string, number>) { pass.viewport = { ...vp }; },
                setVec4 () {},
                addRenderTarget (name: string) { pass.color = name; },
                addDepthStencil (name: string) { pass.depth = name; },
                addTexture (name: string) { pass.input = name; },
                addQueue: () => ({
                    addScene (cam: any, flags: SceneFlags) {
                        if (flags & SceneFlags.UI) pass.ui = cam;
                    },
                    addFullscreenQuad (_material: unknown, index: number) { pass.quad = index; },
                }),
            };
        },
    };
    // 跳过材质加载，保留真实的 pass 排序、相机配置和资源注册逻辑。
    builder._initialized = true;
    return {
        targets, passes, register, ppl,
        resize (camera: any) {
            const { window } = camera;
            builder.windowResize(ppl, window, camera, window.width, window.height);
        },
        frame (...cameras: any[]) {
            passes.length = 0;
            builder.setup(cameras, ppl);
        },
    };
}

function makeScaledCamera (scale: number, over: Record<string, unknown> = {}): any {
    return makeCamera({
        visibility: Layers.Enum.UI_2D,
        clearFlag: ClearFlagBit.ALL,
        clearColor: { x: 0, y: 0, z: 0, w: 1 },
        scene: { spotLights: [], sphereLights: [], pointLights: [], rangedDirLights: [] },
        pipelineSettings: { ...makePipelineSettings(), enableShadingScale: true, shadingScale: scale },
        ...over,
    });
}

describe('Builtin 相机渲染目标', () => {
    test('窗口未变化时，运行时开关和修改倍率会同步更新颜色、深度和 LDR 目标', () => {
        const { resize, frame, passes, targets, register } = makePipeline();
        const camera = makeScaledCamera(0.5);
        const settings = camera.pipelineSettings;
        settings.enableShadingScale = false;
        resize(camera);
        frame(camera);
        expect(passes[0].color).toBe(camera.window.colorName);

        settings.enableShadingScale = true;
        for (const [scale, width, height] of [[0.5, 640, 360], [0.75, 960, 540]]) {
            settings.shadingScale = scale;
            frame(camera);
            const pass = passes[0];
            expect(pass).toMatchObject({ width, height });
            expect(targets.get(pass.color!)).toMatchObject({ width, height });
            expect(targets.get(pass.depth!)).toMatchObject({ width, height });
            expect(targets.get(pass.color!.replace('Radiance', 'LdrColor'))).toMatchObject({ width, height });
            register.mockClear();
            frame(camera);
            expect(register).not.toHaveBeenCalled();
        }

        settings.enableShadingScale = false;
        frame(camera);
        expect(passes[0].color).toBe(camera.window.colorName);
    });

    test('从缩放启动的完整管线切回 1 倍时，补齐原生尺寸的浮点目标', () => {
        const { resize, frame, passes, targets } = makePipeline(true);
        const camera = makeScaledCamera(0.5, { visibility: Layers.Enum.DEFAULT });
        resize(camera);
        frame(camera);
        camera.pipelineSettings.shadingScale = 1;
        frame(camera);
        expect(targets.get(passes[0].color!)).toMatchObject({ width: 1280, height: 720, format: Format.RGBA16F });
        expect(targets.get(passes[0].depth!)).toMatchObject({ width: 1280, height: 720 });
    });
});
