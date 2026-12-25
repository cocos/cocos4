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
    return { ...base, PipelineEventType: jest.requireActual('../../cocos/rendering/pipeline-event').PipelineEventType, rendering, pipeline: { supportsR32FloatTexture: () => false } };
}, { virtual: true });

import { Mat4 } from '../../cocos/core/math/mat4';
import { RenderTexture } from '../../cocos/asset/assets/render-texture';
import { PipelineEventType } from '../../cocos/rendering/pipeline-event';
import { dispatchResizeEvents } from '../../cocos/rendering/custom/framework';
import { LayoutGraphData } from '../../cocos/rendering/custom/layout-graph';
import { WebPipeline } from '../../cocos/rendering/custom/web-pipeline';
import { BuiltinDepthOfFieldPass } from '../../editor/assets/default_renderpipeline/builtin-dof-pass';
import { SceneFlags } from '../../cocos/rendering/custom/types';
import { API, ClearFlagBit, Format, FormatFeatureBit, LoadOp, StoreOp } from '../../cocos/gfx/base/define';
import { Layers } from '../../cocos/scene-graph/layers';
import { CameraUsage } from '../../cocos/render-scene/scene/camera';
import { CameraConfigs, PipelineConfigs } from '../../editor/assets/default_renderpipeline/builtin-pipeline';
import { BloomType, makePipelineSettings } from '../../editor/assets/default_renderpipeline/builtin-pipeline-types';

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
        queues: Array<Record<string, number>>; uniforms: Record<string, Record<string, number>>;
        depthLoad?: LoadOp; depthStore?: StoreOp; clearFlags?: ClearFlagBit;
        input?: string; load?: LoadOp; ui?: any; quad?: number; viewport?: Record<string, number>;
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
            const pass: typeof passes[number] = { width, height, layout, queues: [], uniforms: {} };
            passes.push(pass);
            return {
                setViewport (vp: Record<string, number>) { pass.viewport = { ...vp }; },
                setVec4 (name: string, value: Record<string, number>) { pass.uniforms[name] = { ...value }; },
                addRenderTarget (name: string, load: LoadOp) { pass.color = name; pass.load = load; },
                addDepthStencil (name: string, load: LoadOp, store: StoreOp, _depth: number, _stencil: number, flags: ClearFlagBit) {
                    Object.assign(pass, { depth: name, depthLoad: load, depthStore: store, clearFlags: flags });
                },
                setMat4 () {},
                addTexture (name: string) { pass.input = name; },
                addQueue: () => {
                    const vp = {};
                    pass.queues.push(vp);
                    return {
                        setViewport (value: Record<string, number>) { Object.assign(vp, value); },
                        addScene (cam: any, flags: SceneFlags) {
                            if (flags & SceneFlags.UI) {
                                expect(pass.ui).toBeUndefined();
                                pass.ui = cam;
                            }
                        },
                        addCameraQuad () {},
                        addFullscreenQuad (_material: unknown, index: number) { pass.quad = index; },
                    };
                },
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
        scene: { batches: [{ visFlags: Layers.Enum.UI_2D | Layers.Enum.DEFAULT }], spotLights: [], sphereLights: [], pointLights: [], rangedDirLights: [] },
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

    test('同一窗口两台清色相机的缩放资源独立，交换绘制顺序和运行时改倍率均有效', () => {
        const { resize, frame, passes, targets } = makePipeline(true);
        const left = makeScaledCamera(0.5, { cameraId: 10, viewport: { x: 0, y: 0, width: 0.5, height: 1 } });
        const right = makeScaledCamera(0.75, {
            cameraId: 11, window: left.window, viewport: { x: 0.5, y: 0, width: 0.5, height: 1 },
        });
        left.window.cameras = [left, right];
        resize(left);
        resize(right);
        for (const cameras of [[left, right], [right, left], [left, right]]) {
            frame(...cameras);
            const scenePasses = passes.filter((p) => p.color?.startsWith('ScaledRadiance'));
            expect(scenePasses).toHaveLength(2);
            expect(scenePasses[0].color).not.toBe(scenePasses[1].color);
            expect(scenePasses[0].depth).not.toBe(scenePasses[1].depth);
            for (const [index, pass] of scenePasses.entries()) {
                const scale = cameras[index].pipelineSettings.shadingScale;
                const size = { width: 1280 * scale, height: 720 * scale };
                expect(pass).toMatchObject(size);
                expect(targets.get(pass.color!)).toMatchObject(size);
                expect(targets.get(pass.depth!)).toMatchObject(size);
                const tone = passes.find((p) => p.input === pass.color)!;
                expect(targets.get(tone.color!)).toMatchObject(size);
                const copy = passes.find((p) => p.input === tone.color)!;
                expect(copy.color).toBe(left.window.colorName);
                expect(copy.viewport).toMatchObject({ left: cameras[index] === left ? 0 : 640, width: 640, height: 720 });
            }
            right.pipelineSettings.shadingScale = 0.25;
        }
    });

    test.each([1279, 1280, 1281])('等倍率分屏交换顺序时整张缩放纹理清色，绘制和复制限于实际视口 %i', (width) => {
        const { resize, frame, passes } = makePipeline(true);
        const left = makeScaledCamera(0.75);
        const right = makeScaledCamera(0.75, { window: left.window });
        left.window.width = width;
        for (const camera of [left, right]) {
            camera.viewport = { x: camera === left ? 0 : 0.5, y: 0, width: 0.5, height: 1 };
            Object.assign(camera.pipelineSettings.bloom, {
                type: BloomType.MipmapFilter, enabled: true, mipmapFilterMaterial: {}, iterations: 3,
            });
            resize(camera);
        }
        const scaled = Math.floor(0.75 * width);
        for (const cameras of [[left, right], [right, left], [right]]) {
            frame(...cameras);
            const draws = passes.filter((p) => p.color?.startsWith('ScaledRadiance') && p.layout === 'default');
            const copies = passes.filter((p) => p.color === left.window.colorName);
            expect(draws).toHaveLength(cameras.length);
            expect(copies).toHaveLength(cameras.length);
            cameras.forEach((camera, i) => {
                const a = camera === left ? 0 : Math.round(scaled / 2);
                const b = camera === left ? Math.round(scaled / 2) : scaled;
                const dst = camera === left ? 0 : Math.round(width / 2);
                const end = camera === left ? Math.round(width / 2) : width;
                const draw = draws[i];
                expect(draw.load).toBe(LoadOp.CLEAR);
                expect(draw.viewport?.width ?? draw.width).toBe(scaled);
                expect(draw.queues.length).toBeGreaterThanOrEqual(2);
                for (const queue of draw.queues) expect(queue).toMatchObject({ left: a, width: b - a });
                expect(copies[i].viewport).toMatchObject({ left: dst, width: end - dst });
                expect(copies[i].uniforms.uvRect.x).toBeCloseTo((b - a) / scaled);
                expect(copies[i].uniforms.uvRect.z).toBeCloseTo(a / scaled);
                expect(copies[i].uniforms.uvClamp.x).toBeCloseTo((a + 0.5) / scaled);
                expect(copies[i].uniforms.uvClamp.z).toBeCloseTo((b - 0.5) / scaled);
            });
        }
    });

    test('未缩放的左右相机可混用内置分屏复制和只传 uvRect 的旧自定义复制', () => {
        const { resize, frame, passes } = makePipeline(true);
        const left = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT });
        const right = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT, window: left.window });
        for (const camera of [left, right]) {
            camera.scene.batches = [];
            camera.pipelineSettings.enableShadingScale = false;
            camera.viewport = { x: camera === left ? 0 : 0.5, y: 0, width: 0.5, height: 1 };
            resize(camera);
        }
        right.pipelineSettings._passes = [{
            getConfigOrder: () => 10,
            getRenderOrder: () => 900,
            configCamera: (_camera: any, _ppl: any, cfg: CameraConfigs) => { ++cfg.remainingPasses; },
            setup (ppl: any, _pipeline: any, cfg: CameraConfigs, _camera: any, context: { colorName: string }) {
                --cfg.remainingPasses;
                const pass = ppl.addRenderPass(cfg.nativeWidth, cfg.nativeHeight, 'cc-tone-mapping');
                pass.setViewport(cfg.viewport);
                pass.addRenderTarget(cfg.colorName, LoadOp.CLEAR, StoreOp.STORE);
                pass.addTexture(context.colorName, 'inputTexture');
                pass.setVec4('uvRect', cfg.uvRect);
                pass.addQueue().addFullscreenQuad(cfg.copyAndTonemapMaterial, 1);
                return pass;
            },
        }];
        frame(left, right);
        const copies = passes.filter((p) => p.color === left.window.colorName);
        expect(copies.map((p) => p.quad)).toEqual([2, 1]);
        expect(copies[0].uniforms.uvClamp.z).toBeLessThan(0.5);
        expect(copies[1].uniforms.uvRect).toMatchObject({ x: 0.5, z: 0.5 });
        expect(copies[1].uniforms.uvClamp).toBeUndefined();
    });

    test('自定义 Pass 在配置和绘制时都能读取当前相机原生视口的 uvRect', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.75, {
            visibility: Layers.Enum.DEFAULT,
            viewport: { x: 0.5, y: 0, width: 0.5, height: 1 },
        });
        camera.window.width = 1279;
        const seen: number[][] = [];
        const record = (config: CameraConfigs) => {
            const { x, y, z, w } = config.uvRect;
            seen.push([x, y, z, w]);
        };
        camera.pipelineSettings._passes = [{
            getConfigOrder: () => 10,
            getRenderOrder: () => 900,
            configCamera: (_cam: unknown, _pipeline: unknown, config: CameraConfigs) => record(config),
            setup: (_p: unknown, _pipeline: unknown, config: CameraConfigs, _cam: unknown, _ctx: unknown, prev: unknown) => {
                record(config);
                return prev;
            },
        }];
        resize(camera);
        seen.length = 0;
        frame(camera);
        const nativeUV = [639 / 1279, 1, 640 / 1279, 0];
        expect(seen).toEqual([nativeUV, nativeUV]);
        const copy = passes.find((pass) => pass.quad === 2)!;
        expect(copy.uniforms.uvRect.z).toBeCloseTo(480 / 959, 7);
        camera.viewport = { x: 0, y: 0, width: 1, height: 1 };
        camera.pipelineSettings.enableShadingScale = false;
        seen.length = 0;
        frame(camera);
        expect(seen).toEqual([[1, 1, 0, 0], [1, 1, 0, 0]]);
    });

    test('非 HDR 分屏的透明 UI 队列沿用子视口，FSR 最终复制按原生纹理取样', () => {
        const { resize, frame, passes } = makePipeline();
        const camera = makeScaledCamera(0.5, { viewport: { x: 0, y: 0.5, width: 1, height: 0.5 } });
        Object.assign(camera.pipelineSettings.fsr, { enabled: true, material: {} });
        resize(camera);
        frame(camera);
        const draw = passes.find((p) => p.ui)!;
        expect(draw.queues[draw.queues.length - 1]).toMatchObject({ top: 180, height: 180 });
        const copy = passes[passes.length - 1];
        expect(copy.viewport).toMatchObject({ top: 360, height: 360 });
        expect(copy.uniforms.uvClamp.y).toBeCloseTo(360.5 / 720, 6);
        expect(copy.uniforms.uvClamp.w).toBeCloseTo(719.5 / 720, 6);
    });

    test('同窗相机使用各自的 Bloom 采样链，复用槽位时重新准备相机资源', () => {
        const { resize, frame, passes, targets } = makePipeline(true);
        const a = makeScaledCamera(0.5);
        const b = makeScaledCamera(0.75, { window: a.window });
        a.window.cameras = [a, b];
        for (const camera of [a, b]) {
            Object.assign(camera.pipelineSettings.bloom, {
                type: BloomType.MipmapFilter, enabled: true, mipmapFilterMaterial: {}, iterations: 3,
            });
            resize(camera);
        }
        frame(a, b);
        const prefilters = passes.filter((pass) => pass.layout === 'cc-bloom-mipmap-prefilter');
        expect(prefilters.map((pass) => pass.width)).toEqual([320, 480]);
        expect(prefilters[0].color).not.toBe(prefilters[1].color);
        const size = targets.size;
        a.window.cameras = [b];
        frame(b);
        for (const pass of passes) {
            expect(targets.get(pass.color!)).toMatchObject({ width: pass.width, height: pass.height });
        }
        expect(targets.size).toBe(size);
    });

    test('两台未缩放相机中，第二台动态启用 Bloom 或延迟提供材质均可构图', () => {
        const { resize, frame, passes, targets } = makePipeline(true);
        const a = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT });
        const b = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT, window: a.window });
        for (const camera of [a, b]) {
            Object.assign(camera.pipelineSettings.bloom, {
                type: BloomType.MipmapFilter, enabled: camera === a, mipmapFilterMaterial: {}, iterations: 3,
            });
            resize(camera);
        }
        frame(a, b);
        const count = (name: string) => passes.filter((pass) => pass.layout === name).length;
        expect(count('cc-bloom-mipmap-prefilter')).toBe(1);
        const bloom = b.pipelineSettings.bloom;
        bloom.enabled = true;
        frame(a, b);
        expect(count('cc-bloom-mipmap-prefilter')).toBe(2);
        bloom.iterations = 4;
        frame(a, b);
        for (const pass of passes.filter((p) => p.layout === 'cc-bloom-mipmap-upsample')) {
            expect(targets.get(pass.color!)!.width).toBe(pass.width);
        }
        bloom.mipmapFilterMaterial = null;
        frame(b);
        expect(count('cc-bloom-mipmap-prefilter')).toBe(0);
        bloom.mipmapFilterMaterial = {};
        for (const iterations of [1, 4, 2]) {
            bloom.iterations = iterations;
            frame(b);
            expect(count('cc-bloom-mipmap-downsample')).toBe(iterations);
            expect(count('cc-bloom-mipmap-upsample')).toBe(iterations - 1);
        }
        Object.assign(bloom, { type: BloomType.KawaseDualFilter, kawaseFilterMaterial: {} });
        frame(b);
        expect(count('cc-bloom-prefilter')).toBe(1);
        bloom.type = BloomType.MipmapFilter;
        frame(b);
        expect(count('cc-bloom-mipmap-prefilter')).toBe(1);
    });

    test('真实 Web 资源图中帧内移除相机不覆盖已提交的目标，临时相机复用槽位', () => {
        const { ppl, passes } = makePipeline();
        const pipeline = new WebPipeline(new LayoutGraphData());
        const graph = pipeline.resourceGraph;
        const rt = new RenderTexture();
        const builder = (globalThis as any).__drsPipelineBuilder;
        const previous = builder._pipelineEvent;
        try {
            rt.initialize({ width: 1280, height: 720 });
            const window = rt.window!;
            Object.assign(ppl, {
                addRenderWindow: pipeline.addRenderWindow.bind(pipeline),
                addDepthStencil: pipeline.addDepthStencil.bind(pipeline),
                addRenderTarget: pipeline.addRenderTarget.bind(pipeline),
            });
            const a = makeScaledCamera(0.5, { window });
            const b = makeScaledCamera(0.75, { window });
            window.attachCamera(a);
            window.attachCamera(b);
            const render = (...cameras: any[]) => {
                passes.length = 0;
                dispatchResizeEvents(cameras, builder, ppl as any);
                builder.setup(cameras, ppl);
            };
            builder._pipelineEvent = { emit (type: PipelineEventType, camera: any) {
                if (type === PipelineEventType.RENDER_CAMERA_END && camera === a) window.detachCamera(a);
            } };
            render(a, b);
            const colors = passes.filter((p) => p.color?.startsWith('ScaledRadiance')).map((p) => p.color!);
            expect(colors.map((name) => graph.getDesc(graph.vertex(name)).width)).toEqual([640, 960]);
            window.detachCamera(b);
            const size = graph.nv();
            for (let i = 0; i < 100; ++i) {
                render(makeScaledCamera(i % 2 ? 0.5 : 0.75, { window }));
                expect(graph.getDesc(graph.vertex(passes[0].color!)).width).toBe(i % 2 ? 640 : 960);
            }
            expect(graph.nv()).toBe(size);
        } finally {
            builder._pipelineEvent = previous;
            rt.destroy();
        }
    });

    test('运行时开启 MSAA 和切换采样数时，实际资源图中的颜色、深度描述符匹配', () => {
        const { resize, frame, passes, ppl } = makePipeline(true);
        const pipeline = new WebPipeline(new LayoutGraphData());
        const graph = pipeline.resourceGraph;
        Object.assign(ppl, {
            addTexture: pipeline.addTexture.bind(pipeline),
            addMultisampleRenderPass: (w: number, h: number) => ({
                ...ppl.addRenderPass(w, h, 'default'), resolveRenderTarget () {},
            }),
        });
        const a = makeScaledCamera(0.5);
        const b = makeScaledCamera(0.5, { window: a.window });
        a.window.cameras = [a, b];
        resize(a);
        resize(b);
        frame(a, b);
        const samples = (name: string) => graph.getDesc(graph.vertex(name)).sampleCount;
        for (const camera of [a, b]) camera.pipelineSettings.msaa.enabled = true;
        a.pipelineSettings.msaa.sampleCount = 2;
        b.pipelineSettings.msaa.sampleCount = 4;
        frame(a, b);
        const msaa = passes.filter((p) => p.color?.startsWith('MsaaRadiance'));
        expect(msaa.map((p) => samples(p.color!))).toEqual([2, 4]);
        expect(msaa.map((p) => samples(p.depth!))).toEqual([2, 4]);
        a.window.cameras = [b];
        frame(b);
        const four = passes[0].color!;
        expect(samples(four)).toBe(4);
        b.pipelineSettings.msaa.sampleCount = 2;
        frame(b);
        expect(samples(passes[0].color!)).toBe(2);
        expect(samples(passes[0].depth!)).toBe(2);
        expect(passes[0].color).not.toBe(four);
    });

    test('未缩放时逆序注册的自定义 Pass 仍按配置顺序准备相互依赖的资源', () => {
        const { resize, frame, targets, ppl } = makePipeline();
        const camera = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT });
        const order: string[] = [];
        const producer = {
            getConfigOrder: () => 10, getRenderOrder: () => 400,
            windowResize () {
                order.push('A');
                ppl.addRenderTarget('Aux', Format.RGBA8, camera.window.width, camera.window.height);
            },
        };
        const consumer = {
            getConfigOrder: () => 20, getRenderOrder: () => 200,
            windowResize () {
                order.push('B');
                expect(targets.get('Aux')?.width).toBe(camera.window.width);
            },
        };
        camera.pipelineSettings._passes = [consumer, producer];
        for (const width of [1280, 960]) {
            camera.window.width = width;
            resize(camera);
            frame(camera);
            frame(camera);
        }
        expect(order).toEqual(['A', 'B', 'A', 'B']);
        expect(camera.pipelineSettings._passes).toEqual([consumer, producer]);
    });

    test('简单 HUD 不覆盖原生尺寸 HDR 附件，动态加入的 Pass 只在目标变化时重新初始化', () => {
        const { resize, frame, targets, passes } = makePipeline(true);
        const game = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT });
        const hud = makeScaledCamera(1, { window: game.window, clearFlag: ClearFlagBit.DEPTH_STENCIL });
        resize(game);
        resize(hud);
        frame(game, hud);
        expect(targets.get(passes[0].color!)!.format).toBe(Format.RGBA16F);
        const windowResize = jest.fn();
        game.pipelineSettings._passes = [{ getConfigOrder: () => 0, getRenderOrder: () => 350, windowResize }];
        frame(game, hud);
        frame(game, hud);
        expect(windowResize).toHaveBeenCalledTimes(1);
        game.pipelineSettings.shadingScale = 0.5;
        frame(game, hud);
        expect(windowResize).toHaveBeenCalledTimes(2);
        resize(game);
        frame(game, hud);
        expect(windowResize).toHaveBeenCalledTimes(3);
    });

    test('DOF 收尾时从相机尺寸复制到窗口，同窗 Gaussian 不会每帧重新注册', () => {
        const { resize, frame, passes, ppl, register } = makePipeline();
        ppl.device.getFormatFeatures = () => FormatFeatureBit.SAMPLED_TEXTURE | FormatFeatureBit.LINEAR_FILTER;
        const a = makeScaledCamera(0.5);
        const b = makeScaledCamera(0.75, { window: a.window, viewport: { x: 0.5, y: 0, width: 0.5, height: 1 } });
        for (const camera of [a, b]) {
            const dof = new BuiltinDepthOfFieldPass() as any;
            dof._enableDof = true;
            dof._material = { passes: [{}, {}] };
            camera.pipelineSettings._passes = [dof];
            camera.node = { worldMatrix: {} };
            resize(camera);
        }
        frame(a, b);
        register.mockClear();
        frame(a, b);
        expect(register).not.toHaveBeenCalled();
        const final = passes.filter((p) => p.color === a.window.colorName);
        expect(final.map((p) => p.width)).toEqual([1280, 1280]);
        expect(final[1].viewport).toMatchObject({ left: 640, width: 640 });
        const outputs = passes.filter((p) => p.layout === 'cc-dof-coc');
        expect(final.map((p) => p.input)).toEqual(outputs.map((p) => p.color));

        a.pipelineSettings._passes[0]._material = { passes: [{}] };
        a.matView = new Mat4();
        frame(a);
        const gather = passes.find((p) => p.layout === 'cc-dof-gather')!;
        expect(gather.width).toBe(640);
        expect(passes[passes.length - 1]).toMatchObject({ input: gather.color, width: 1280, color: a.window.colorName });
    });

    test.each([false, true])('缩放 UI 只在 RGBA8 目标绘制一次，浮点输出 %s', (hdr) => {
        const { resize, frame, passes, targets } = makePipeline(hdr);
        const camera = makeScaledCamera(0.5);
        resize(camera);
        frame(camera);
        const ui = passes.filter((pass) => pass.ui === camera);
        expect(ui).toHaveLength(1);
        expect(targets.get(ui[0].color!)).toEqual({ width: 640, height: 360, format: Format.RGBA8 });
        expect(ui[0]).toMatchObject({ layout: 'default', viewport: { width: 640, height: 360 } });
        expect(passes[passes.length - 1]).toMatchObject({ input: ui[0].color, color: camera.window.colorName, quad: 1 });
        if (hdr) {
            expect(passes.map((pass) => pass.quad)).toEqual([undefined, 0, undefined, 1]);
            expect(passes[1].color).toBe(ui[0].color);
            expect(ui[0]).toMatchObject({ load: LoadOp.LOAD, depth: passes[0].depth });
            expect(targets.get(passes[0].color!)!.format).toBe(Format.RGBA16F);
        } else {
            expect(passes).toHaveLength(2);
        }
    });

    test('浮点输出和 FXAA 同时开启时，分屏 UI 使用缩放后的视口，最终复制使用窗口视口', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.5, {
            visibility: Layers.Enum.DEFAULT | Layers.Enum.UI_2D,
            viewport: { x: 0.5, y: 0, width: 0.5, height: 1 },
        });
        Object.assign(camera.pipelineSettings.fxaa, { enabled: true, material: {} });
        resize(camera);
        frame(camera);
        const ui = passes.find((pass) => pass.ui === camera)!;
        expect(ui.viewport).toMatchObject({ left: 320, width: 320, height: 360 });
        expect(passes[passes.indexOf(ui) + 1].input).toBe(ui.color);
        expect(passes[passes.length - 1].viewport).toMatchObject({ left: 640, width: 640, height: 720 });
    });

    test.each([false, true])('全局 DRS 优先于 DEFAULT 相机的本地 1 倍设置，UI 跟随显式开关 %s', (enabled) => {
        const { resize, frame, passes, ppl } = makePipeline(true);
        const camera = makeScaledCamera(1, { visibility: Layers.Enum.DEFAULT | Layers.Enum.UI_2D });
        camera.pipelineSettings.enableShadingScale = enabled;
        ppl.shadingScale = 0.7;
        resize(camera);
        frame(camera);
        expect(passes[0].width).toBe(896);
        const ui = passes.filter((p) => p.ui === camera);
        expect(ui).toHaveLength(1);
        expect(ui[0].width).toBe(enabled ? 896 : 1280);
    });

    test('缩放 HDR 相机中 UI 显隐不改变场景色调映射和放大顺序', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.5, { visibility: Layers.Enum.DEFAULT });
        resize(camera);
        for (const visible of [false, true, false]) {
            camera.scene.batches = [{ visFlags: visible ? Layers.Enum.DEFAULT : Layers.Enum.UI_2D }];
            frame(camera);
            expect(passes.filter((p) => p.ui)).toHaveLength(visible ? 1 : 0);
            const quads = passes.filter((p) => p.quad !== undefined);
            expect(quads.map((p) => [p.quad, p.width])).toEqual([[0, 640], [1, 1280]]);
            expect(quads[1].input).toBe(quads[0].color);
        }
        camera.pipelineSettings.enableShadingScale = false;
        frame(camera);
        expect(passes).toHaveLength(2);
        expect(passes[1]).toMatchObject({ quad: 0, color: camera.window.colorName, width: 1280 });
    });

    test('Web 混合 HDR 相机恢复原生分辨率时，UI 使用 default 阶段并保留窗口颜色', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.5, { visibility: Layers.Enum.DEFAULT | Layers.Enum.UI_2D });
        resize(camera);
        for (const [enabled, scale] of [[true, 0.5], [false, 0.5], [true, 0.75], [true, 1]] as const) {
            camera.pipelineSettings.enableShadingScale = enabled;
            camera.pipelineSettings.shadingScale = scale;
            frame(camera);
            const width = enabled ? 1280 * scale : 1280;
            const ui = passes.filter((pass) => pass.ui);
            expect(ui).toHaveLength(1);
            expect(ui[0]).toMatchObject({ layout: 'default', width, load: LoadOp.LOAD, depthLoad: LoadOp.CLEAR });
            if (width === 1280) {
                expect(ui[0]).toMatchObject({ color: camera.window.colorName, depth: camera.window.depthStencilName });
                expect(passes[1]).toMatchObject({ quad: 0, color: camera.window.colorName });
            }
        }
        camera.scene.batches = [];
        frame(camera);
        expect(passes).toHaveLength(2);
    });

    test('后续 Pass 需要场景深度时，UI 清除和丢弃的是独立的深度模板附件', () => {
        const { resize, frame, passes, targets } = makePipeline(true);
        const camera = makeScaledCamera(0.5);
        resize(camera);
        frame(camera);
        let depth = '';
        camera.pipelineSettings._passes = [{
            getConfigOrder: () => 0,
            getRenderOrder: () => 350,
            configCamera: (_camera: any, _ppl: any, cfg: CameraConfigs) => { cfg.enableStoreSceneDepth = true; },
            setup: (_ppl: any, _cfg: any, _cameraCfg: any, _camera: any, ctx: any, pass: any) => {
                depth = ctx.depthStencilName;
                return pass;
            },
        }];
        frame(camera);
        const ui = passes.find((p) => p.ui)!;
        expect(depth).toBe(passes[0].depth);
        expect(passes[0].depthStore).toBe(StoreOp.STORE);
        expect(ui.depth).not.toBe(depth);
        expect(ui).toMatchObject({ depthLoad: LoadOp.CLEAR, depthStore: StoreOp.DISCARD, clearFlags: ClearFlagBit.DEPTH_STENCIL });
        expect(targets.get(ui.depth!)).toEqual({ width: 640, height: 360, format: Format.DEPTH_STENCIL });
    });

    test('Native 全屏使用色调映射的 UI 队列，分屏保留独立视口', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.5);
        resize(camera);
        const configs = (globalThis as any).__drsPipelineBuilder._configs;
        configs.isWeb = false;
        try {
            camera.scene.batches = [];
            frame(camera);
            expect(passes).toHaveLength(3);
            expect(passes[1]).toMatchObject({ quad: 0, width: 640, ui: camera, depthLoad: LoadOp.CLEAR });
            expect(passes[2]).toMatchObject({ quad: 1, input: passes[1].color });
            camera.viewport = { x: 0.5, y: 0, width: 0.5, height: 1 };
            frame(camera);
            const ui = passes.find((p) => p.ui)!;
            expect(ui).toMatchObject({ layout: 'default', load: LoadOp.LOAD, viewport: { left: 320, width: 320 } });
        } finally {
            configs.isWeb = true;
        }
    });

    test('FSR 从已经绘制 UI 的低分辨率 LDR 目标采样，最终写回原尺寸窗口', () => {
        const { resize, frame, passes } = makePipeline(true);
        const camera = makeScaledCamera(0.5);
        Object.assign(camera.pipelineSettings.fsr, { enabled: true, material: {} });
        resize(camera);
        frame(camera);
        expect(passes.filter((pass) => pass.ui)).toHaveLength(1);
        const ui = passes.find((pass) => pass.ui)!;
        const easu = passes.find((pass) => pass.layout === 'cc-fsr-easu')!;
        expect(easu.input).toBe(ui.color);
        expect(passes[passes.length - 1]).toMatchObject({
            layout: 'cc-fsr-rcas', input: easu.color, color: camera.window.colorName, width: 1280, height: 720,
        });
    });
});
