import { EffectAsset } from '../../cocos/asset/assets/effect-asset';
import { Material } from '../../cocos/asset/assets/material';
import { ClearFlagBit, Format, FormatFeatureBit, Rect, ShaderInfo, ShaderStage, ShaderStageFlagBit, SurfaceTransform, TextureUsageBit } from '../../cocos/gfx';
import { WebGLBuffer } from '../../cocos/gfx/webgl/webgl-buffer';
import { WebGLCmdFuncCreateFramebuffer } from '../../cocos/gfx/webgl/webgl-commands';
import { WebGL2Buffer } from '../../cocos/gfx/webgl2/webgl2-buffer';
import { WebGL2CmdFuncCreateFramebuffer } from '../../cocos/gfx/webgl2/webgl2-commands';
import { WebGLDeviceManager } from '../../cocos/gfx/webgl/webgl-define';
import { WebGLShader } from '../../cocos/gfx/webgl/webgl-shader';
import { WebGL2DeviceManager } from '../../cocos/gfx/webgl2/webgl2-define';
import { WebGL2Shader } from '../../cocos/gfx/webgl2/webgl2-shader';
import { ForwardPipeline } from '../../cocos/rendering/forward/forward-pipeline';
import { ForwardStage } from '../../cocos/rendering/forward/forward-stage';
import { PostProcessStage } from '../../cocos/rendering/deferred/postprocess-stage';
import { DeferredPipeline } from '../../cocos/rendering/deferred/deferred-pipeline';
import { MainFlow } from '../../cocos/rendering/deferred/main-flow';
import { getScaledCameraArea } from '../../cocos/rendering/pipeline-funcs';
import { PipelineStateManager } from '../../cocos/rendering/pipeline-state-manager';
import { PipelineUBO } from '../../cocos/rendering/pipeline-ubo';
import { UBOCameraEnum } from '../../cocos/rendering/define';
import { SkyBoxFlagValue } from '../../cocos/render-scene/scene/camera';
import { Layers } from '../../cocos/scene-graph/layers';

function makeCamera (scale = 0.5): any {
    return {
        scene: {}, screenScale: scale, clearFlag: ClearFlagBit.ALL, clearColor: { x: 0, y: 0, z: 0, w: 1 },
        clearDepth: 1, clearStencil: 0, visibility: Layers.Enum.UI_2D,
        window: { width: 1280, height: 960, swapchain: {}, framebuffer: { name: 'window' } },
        viewport: { x: 0, y: 0, width: 1, height: 1 },
    };
}

afterEach(() => { jest.restoreAllMocks(); });

describe('legacy camera scaling', () => {
    it('accepts an empty frame before pipeline activation', () => {
        new ForwardPipeline().render([]);
    });

    it.each([1, -1])('preserves legacy quad UVs for every surface transform (signY=%s)', (sign) => {
        const { pipe, device } = createRenderer(true);
        device.capabilities.screenSpaceSignY = sign;
        pipe._width = pipe._height = 8;
        const area = new Rect(1, 2, 4, 5);
        const left = 1 / 8;
        const right = 5 / 8;
        const [bottom, top] = sign > 0 ? [2 / 8, 7 / 8] : [7 / 8, 2 / 8];
        for (const [rotation, expected] of [
            [SurfaceTransform.IDENTITY, [left, bottom, right, bottom, left, top, right, top]],
            [SurfaceTransform.ROTATE_90, [right, bottom, right, top, left, bottom, left, top]],
            [SurfaceTransform.ROTATE_180, [left, top, right, top, left, bottom, right, bottom]],
            [SurfaceTransform.ROTATE_270, [left, top, left, bottom, right, top, right, bottom]],
        ]) {
            const data: Float32Array = pipe._genQuadVertexData(rotation, area);
            expect(Array.from(data).filter((_, i) => i % 4 >= 2)).toEqual(expected);
        }
    });

    it('keeps the shared quad index buffer alive if the second input assembler fails', () => {
        const { pipe, device } = createRenderer(true);
        const first = pipe._createQuadInputAssembler();
        device.createInputAssembler.mockReturnValueOnce(null);
        expect(pipe._createQuadInputAssembler(undefined, first.quadIB).quadIA).toBeNull();
        expect(device.createBuffer).toHaveBeenCalledTimes(3);
        expect(first.quadIB.destroy).not.toHaveBeenCalled();
        expect(device.createBuffer.mock.results[2].value.destroy).toHaveBeenCalledTimes(1);
        const second = pipe._createQuadInputAssembler(undefined, first.quadIB);
        expect(second.quadIB).toBe(first.quadIB);
        expect(first.quadIB.update).toHaveBeenCalledTimes(1);
    });

    it('leaves invalid scales and cameras that load prior attachments untouched', () => {
        const area = new Rect(1, 2, 3, 4);
        for (const scale of [0, -1, 1, 2, NaN, Infinity]) {
            expect(getScaledCameraArea(makeCamera(scale), area)).toBe(0);
        }
        for (const clearFlag of [ClearFlagBit.NONE, ClearFlagBit.DEPTH_STENCIL, ClearFlagBit.COLOR]) {
            expect(getScaledCameraArea({ ...makeCamera(), clearFlag }, area)).toBe(0);
        }
        expect(area).toEqual(new Rect(1, 2, 3, 4));
    });

    it('accepts skybox cameras that also clear depth and stencil', () => {
        const camera = makeCamera();
        camera.clearFlag = SkyBoxFlagValue.VALUE | ClearFlagBit.DEPTH_STENCIL;
        expect(getScaledCameraArea(camera, new Rect())).toBe(Math.fround(camera.screenScale));
    });

    it('rounds shared edges, keeps the intermediate viewport local and clamps tiny targets', () => {
        const camera = makeCamera();
        camera.window.width = 1279;
        camera.viewport.width = 0.5;
        const area = new Rect();
        const dst = new Rect();
        expect(getScaledCameraArea(camera, area, dst)).toBe(Math.fround(camera.screenScale));
        expect(dst).toEqual(new Rect(0, 0, 640, 960));
        expect(area).toEqual(new Rect(0, 0, 320, 480));
        camera.viewport.x = 0.5;
        camera.screenScale = 0.75;
        expect(getScaledCameraArea(camera, area, dst)).toBe(Math.fround(camera.screenScale));
        expect(dst).toEqual(new Rect(640, 0, 639, 960));
        expect(area).toEqual(new Rect(0, 0, 479, 720));
        camera.window.width = camera.window.height = 2;
        camera.screenScale = 0.1;
        expect(getScaledCameraArea(camera, area)).toBe(Math.fround(camera.screenScale));
        expect(area).toEqual(new Rect(0, 0, 1, 1));
    });

    it.each([[1600, 0.29, 464], [720, 0.35, 252], [1200, 0.39, 467], [640, 0.7, 448]])(
        'matches native float math at %i × %f', (width, scale, expected) => {
            const camera = makeCamera(scale);
            camera.window.width = width;
            const area = new Rect();
            getScaledCameraArea(camera, area);
            expect(area.width).toBe(expected);
        },
    );

    it('keeps deferred lighting uniforms separate from the final UI viewport', () => {
        const camera = makeCamera();
        camera.viewport.x = camera.viewport.width = 0.5;
        const cv = new Float32Array(UBOCameraEnum.COUNT);
        const offset = UBOCameraEnum.VIEW_PORT_OFFSET;
        jest.spyOn(PipelineUBO, 'updateCameraUBOView').mockImplementation(() => {
            cv.set([640, 0, 640, 960], offset);
            cv.set([1, 1, 1, 1], UBOCameraEnum.SCREEN_SCALE_OFFSET);
        });
        const ubo = Object.assign(Object.create(PipelineUBO.prototype), {
            _cameraUBO: cv,
            _pipeline: {
                getMacroInt: () => 1,
                hasScaledCamera: () => true,
                getCameraScalePass: (_, area) => {
                    area.copy(new Rect(0, 0, 320, 480));
                    return { scale: 0.5 };
                },
                globalDSManager: { bindBuffer: jest.fn(), update: jest.fn() },
                descriptorSet: { getBuffer: jest.fn() },
                commandBuffers: [{ updateBuffer: jest.fn() }],
            },
        });
        ubo.updateCameraUBO(camera);
        expect(Array.from(cv.slice(offset, offset + 4))).toEqual([640, 0, 640, 960]);
        ubo.updateCameraUBO(camera, true);
        expect(Array.from(cv.slice(offset, offset + 4))).toEqual([0, 0, 320, 480]);
        expect(Array.from(cv.slice(UBOCameraEnum.SCREEN_SCALE_OFFSET, UBOCameraEnum.SCREEN_SCALE_OFFSET + 4))).toEqual([0.5, 0.5, 2, 2]);

        // A failed setup on the next frame must also restore the original uniforms.
        ubo._pipeline.hasScaledCamera = () => false;
        ubo.updateCameraUBO(camera, true);
        expect(Array.from(cv.slice(offset, offset + 4))).toEqual([640, 0, 640, 960]);
        expect(Array.from(cv.slice(UBOCameraEnum.SCREEN_SCALE_OFFSET, UBOCameraEnum.SCREEN_SCALE_OFFSET + 4))).toEqual([1, 1, 1, 1]);
    });
});

const initializeMaterial = Material.prototype.initialize;

function createRenderer (deferred: boolean) {
    const calls: string[] = [];
    const targets: any[] = [];
    const cmd = {
        beginRenderPass: (pass, fb, area) => {
            targets.push({ fb, area: { ...area } });
            calls.push(fb.name || 'offscreen');
        },
        endRenderPass: () => calls.push('end'),
        bindPipelineState: jest.fn(), bindInputAssembler: jest.fn(), bindDescriptorSet: jest.fn(),
        draw: () => calls.push('copy'),
    };
    const descriptorSet = { bindTexture: jest.fn(), bindSampler: jest.fn(), update: jest.fn() };
    const pass = { descriptorSet, getShaderVariant: (): { ensureCompiled(): boolean } | null => ({ ensureCompiled: () => true }) };
    jest.spyOn(Material.prototype, 'initialize').mockImplementation(function (this: Material) {
        Object.defineProperty(this, 'passes', { value: [pass] });
    });
    jest.spyOn(Material.prototype, 'destroy').mockReturnValue(true);
    jest.spyOn(PipelineStateManager, 'getOrCreatePipelineState').mockReturnValue({} as any);
    const device = {
        capabilities: { screenSpaceSignY: 1 },
        getFormatFeatures: jest.fn(() => FormatFeatureBit.SAMPLED_TEXTURE | FormatFeatureBit.LINEAR_FILTER),
        createBuffer: jest.fn((): { update: jest.Mock; destroy: jest.Mock } | null => ({ update: jest.fn(), destroy: jest.fn() })),
        createInputAssembler: jest.fn((): { destroy: jest.Mock } | null => ({ destroy: jest.fn() })),
        createTexture: jest.fn((info) => ({ ...info, destroy: jest.fn() })),
        createFramebuffer: jest.fn((info) => ({ ...info, destroy: jest.fn() })),
    };
    const pipe: any = deferred ? new DeferredPipeline() : new ForwardPipeline();
    Object.assign(pipe, {
        _device: device, _commandBuffers: [cmd], _globalDSManager: { linearSampler: {} },
        _pipelineSceneData: { renderObjects: [], postprocessMaterial: { passes: [pass] }, shadingScale: 1 },
        _pipelineUBO: { updateCameraUBO: jest.fn(), updateShadowUBO: jest.fn() },
        getPipelineRenderData: () => ({ outputRenderTargets: [{}] }),
        getRenderPass: () => ({}), createRenderPass: () => ({ destroy: jest.fn() }),
    });
    const queue = {
        clear: jest.fn(), sort: jest.fn(), recordCommandBuffer: jest.fn(),
        gatherLightPasses: jest.fn(), gatherShadowPasses: jest.fn(),
    };
    const stage = deferred ? new PostProcessStage() : new ForwardStage();
    Object.assign(stage, {
        _pipeline: pipe, _uiPhase: { render: () => calls.push('ui') },
        _renderQueues: [queue, queue], _additiveLightQueue: queue, _planarQueue: queue,
    });
    const render = (...cameras) => {
        pipe._prepareCameraScalePasses(cameras);
        cameras.forEach((camera) => stage.render(camera));
    };
    return { device, render, calls, targets, pipe, descriptorSet, pass };
}

describe('legacy deferred pipeline', () => {
    it.each([false, true])('submits a scaled UI batch only in the final pass (mixed scene and bloom=%s)', (mixed) => {
        const { pipe, pass, targets } = createRenderer(true);
        const flow = new MainFlow();
        flow.initialize({ ...MainFlow.initInfo, stages: [] });
        const [gbuffer, lighting, bloom, post] = flow.stages as any[];
        const camera = makeCamera();
        const ia = {};
        camera.scene.batches = [{
            visFlags: camera.visibility, shaders: [{}], inputAssembler: ia, descriptorSet: {},
            passes: [{ ...pass, phase: post._uiPhase._phaseID, passID: 0xFFFFFFFF }],
        }];
        const draws: Rect[] = [];
        Object.assign(pipe.commandBuffers[0], {
            setScissor: jest.fn(), setViewport: jest.fn(),
            draw: (input) => { if (input === ia) draws.push(targets[targets.length - 1].area); },
        });
        pipe.bloomEnabled = mixed;
        pipe.pipelineSceneData.deferredLightingMaterial = { passes: [pass] };
        if (mixed) pipe.pipelineSceneData.renderObjects.push({ model: { subModels: [] } });
        pipe.getPipelineRenderData = () => ({
            gbufferRenderTargets: [{}, {}, {}], outputDepth: {}, outputFrameBuffer: { renderPass: {} },
            outputRenderTargets: [{}], bloom: { combineTex: {} },
        });
        // Run the real main flow, both UI phases and the copy, without GPU lighting or bloom setup.
        gbuffer.render = bloom.render = jest.fn();
        Object.assign(lighting, {
            _pipeline: pipe, _flow: flow, _descriptorSet: pass.descriptorSet, gatherLights: jest.fn(),
            _planarQueue: { gatherShadowPasses: jest.fn(), recordCommandBuffer: jest.fn() },
        });
        Object.assign(post, { _pipeline: pipe, _stageDesc: pass.descriptorSet });
        lighting._uiPhase.activate(pipe);
        post._uiPhase.activate(pipe);
        pipe._quadIAOnscreen = pipe._quadIAOffscreen = {};
        pipe._prepareCameraScalePasses([camera]);
        flow.render(camera);
        expect(draws).toEqual([{ x: 0, y: 0, width: 640, height: 480 }]);
        expect(targets[targets.length - 1].fb).toBe(camera.window.framebuffer);
        post.enabled = false;
        draws.length = 0;
        flow.render(camera);
        expect(draws).toEqual([{ x: 0, y: 0, width: 1280, height: 960 }]);
    });

    it('resizes only the current G-buffer and lighting framebuffer after a window resize', () => {
        const { pipe, device } = createRenderer(true);
        delete pipe.getPipelineRenderData;
        device.createTexture.mockImplementation((info) => ({ ...info, resize: jest.fn(), destroy: jest.fn() }));
        pipe._width = pipe._height = 64;
        const old = pipe.getPipelineRenderData();
        pipe._ensureEnoughSize([makeCamera()]);
        const data = pipe.getPipelineRenderData();
        const gbuffer = data.gbufferFrameBuffer;
        const lighting = data.outputFrameBuffer;
        device.createFramebuffer.mockClear();
        pipe.shadingScale = 0.75;
        expect(device.createFramebuffer).toHaveBeenCalledTimes(2);
        expect(old.outputFrameBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gbuffer.destroy).toHaveBeenCalledTimes(1);
        expect(lighting.destroy).toHaveBeenCalledTimes(1);
        expect(data.gbufferFrameBuffer.colorTextures).toHaveLength(3);
        expect(data.gbufferFrameBuffer.depthStencilTexture).toBe(data.outputDepth);
        expect(data.outputFrameBuffer.colorTextures).toEqual(data.outputRenderTargets);
        expect(data.outputFrameBuffer.destroy).not.toHaveBeenCalled();
        expect(data.outputDepth.resize).toHaveBeenCalledWith(960, 720);
        pipe.shadingScale = 1;
        expect(data.outputRenderTargets[0].resize).toHaveBeenLastCalledWith(1280, 960);
    });
});

describe.each([false, true])('legacy final stage (deferred=%s)', (deferred) => {
    it('applies runtime DRS only to opted-in UI cameras, then restores the camera setting', () => {
        const { pipe, render, targets } = createRenderer(deferred);
        const camera = makeCamera();
        const hud = { ...camera, clearFlag: ClearFlagBit.DEPTH_STENCIL };
        const direct = { ...camera, screenScale: 1 };
        for (const [request, runtime, expected] of [[0.75, 0.5, 0.5], [0.5, 0.75, 0.75], [0.5, 1, 0.5]]) {
            camera.screenScale = request;
            pipe.pipelineSceneData.shadingScale = runtime;
            targets.length = 0;
            render(camera, hud, direct);
            expect(pipe.getCameraScalePass(camera).scale).toBe(expected);
            expect(targets[0].area).toMatchObject({ width: 1280 * expected, height: 960 * expected });
            expect(targets.slice(1).map((t) => t.area.width)).toEqual([1280, 1280, 1280]);
            expect(pipe.getCameraScalePass(hud)).toBeNull();
            expect(pipe.getCameraScalePass(direct)).toBeNull();
            expect(camera.screenScale).toBe(request);
        }
    });

    it('keeps runtime DRS on a DEFAULT camera sharing a window with scaled UI', () => {
        const { pipe, render, targets } = createRenderer(deferred);
        const ui = makeCamera();
        const scene = { ...ui, visibility: Layers.Enum.DEFAULT, screenScale: 1 };
        const hud = { ...scene, clearFlag: ClearFlagBit.DEPTH_STENCIL };
        pipe.pipelineSceneData.shadingScale = 0.75;
        for (const cameras of [[scene, ui], [ui, scene]]) {
            targets.length = 0;
            render(...cameras, hud);
            expect(pipe.getCameraScalePass(scene)?.scale).toBe(0.75);
            expect(targets.map(t => t.area.width)).toEqual([960, 1280, 960, 1280, 1280]);
            expect(pipe.getCameraScalePass(hud)).toBeNull();
        }
        // Keep the legacy path in other windows and when the opt-in disappears.
        render(scene, { ...ui, window: { ...ui.window } });
        expect(pipe.hasScaledCamera(scene.window)).toBe(false);
        render(scene);
        expect(pipe.hasScaledCamera(scene.window)).toBe(false);
        pipe.pipelineSceneData.shadingScale = 1;
        render(ui, scene);
        expect(pipe.getCameraScalePass(scene)).toBeNull();
        expect(pipe.getCameraScalePass(ui).scale).toBe(0.5);
    });

    it.each([Layers.Enum.UI_2D, Layers.Enum.DEFAULT])('aligns the split viewport and final UBO for layer %i', (visibility) => {
        const { pipe } = createRenderer(deferred);
        const left = makeCamera(0.5);
        left.window.width = 1279;
        left.viewport.width = 0.5;
        const right = { ...left, visibility, screenScale: 1, viewport: { ...left.viewport, x: 0.5 } };
        pipe.pipelineSceneData.shadingScale = 0.75;
        pipe._prepareCameraScalePasses([right, left]);
        const cv = new Float32Array(UBOCameraEnum.COUNT);
        const offset = UBOCameraEnum.VIEW_PORT_OFFSET;
        jest.spyOn(PipelineUBO, 'updateCameraUBOView').mockImplementation(() => {
            cv.set([479.625, 0, 479.625, 720], offset);
            cv.set([0.75, 0.75, 4 / 3, 4 / 3], UBOCameraEnum.SCREEN_SCALE_OFFSET);
        });
        pipe.getMacroInt = () => Number(deferred);
        pipe._descriptorSet = { getBuffer: jest.fn() };
        pipe._globalDSManager = { bindBuffer: jest.fn(), update: jest.fn() };
        pipe._commandBuffers[0].updateBuffer = jest.fn();
        const ubo = Object.assign(Object.create(PipelineUBO.prototype), { _cameraUBO: cv, _pipeline: pipe });
        ubo.updateCameraUBO(left, deferred);
        expect(cv[UBOCameraEnum.SCREEN_SCALE_OFFSET]).toBe(0.75);
        expect(Array.from(cv.slice(offset, offset + 4))).toEqual([0, 0, 480, 720]);
        ubo.updateCameraUBO(right);
        if (deferred) {
            expect(Array.from(cv.slice(offset, offset + 4))).toEqual([479.625, 0, 479.625, 720]);
            ubo.updateCameraUBO(right, true);
        }
        const scene = visibility === Layers.Enum.DEFAULT;
        expect(Array.from(cv.slice(offset, offset + 4))).toEqual(scene ? [0, 0, 479, 720] : [640, 0, 639, 960]);
        expect(cv[UBOCameraEnum.SCREEN_SCALE_OFFSET]).toBe(scene ? 0.75 : 1);
        expect(cv[UBOCameraEnum.SCREEN_SCALE_OFFSET + 2]).toBeCloseTo(scene ? 4 / 3 : 1);
    });

    it('draws UI with matching stencil before the copy, then draws the HUD directly', () => {
        const { render, calls, targets, pipe, descriptorSet } = createRenderer(deferred);
        const camera = makeCamera();
        render(camera, { ...camera, clearFlag: ClearFlagBit.DEPTH_STENCIL });
        const fb = targets[0].fb;
        expect(fb.colorTextures[0]).toMatchObject({ width: 640, height: 480, format: Format.RGBA8 });
        expect(fb.colorTextures[0].usage & TextureUsageBit.SAMPLED).toBeTruthy();
        expect(fb.depthStencilTexture).toMatchObject({ width: 640, height: 480, format: Format.DEPTH_STENCIL });
        expect(descriptorSet.bindTexture).toHaveBeenCalledWith(0, fb.colorTextures[0]);
        expect(targets[1].area).toMatchObject({ width: 1280, height: 960 });
        expect(calls).toEqual(['offscreen', 'ui', 'end', 'window', 'copy', 'end', 'window', 'ui', 'end']);
        expect(pipe.pipelineSceneData.shadingScale).toBe(1);
    });

    it('preserves float RenderTexture precision and falls back when filtering is unavailable', () => {
        const { pipe, render, targets, device } = createRenderer(deferred);
        const camera = makeCamera();
        render(camera);
        camera.window.swapchain = null;
        camera.window.framebuffer.colorTextures = [{ format: Format.RGBA16F }];
        render(camera);
        expect(targets[0].fb.destroy).toHaveBeenCalledTimes(1);
        expect(targets[2].fb.colorTextures[0].format).toBe(Format.RGBA16F);
        device.getFormatFeatures.mockReturnValue(FormatFeatureBit.SAMPLED_TEXTURE);
        render(camera);
        expect(pipe.getCameraScalePass(camera)).toBeNull();
        expect(targets[4].fb).toBe(camera.window.framebuffer);
    });

    it('keeps independent targets, reuses stable sizes, and releases unused attachments', () => {
        const { render, targets, device, pipe } = createRenderer(deferred);
        const camera = makeCamera();
        camera.viewport.width = 0.5;
        const right = { ...camera, viewport: { ...camera.viewport, x: 0.5 }, screenScale: 0.75, visibility: camera.visibility | Layers.Enum.DEFAULT };
        render(camera, right);
        expect(targets[0].fb).not.toBe(targets[2].fb);
        expect(targets[2].area).toMatchObject({ x: 0, width: 480, height: 720 });
        expect(targets[3].area).toMatchObject({ x: 640, width: 640, height: 960 });
        camera.screenScale = 0.5;
        render(camera);
        expect(targets[4].fb).toBe(targets[0].fb);
        expect(device.createTexture).toHaveBeenCalledTimes(4);
        camera.screenScale = 0.75;
        render(camera);
        expect(targets[0].fb.colorTextures[0].destroy).toHaveBeenCalledTimes(1);
        expect(targets[0].fb.depthStencilTexture.destroy).toHaveBeenCalledTimes(1);
        pipe.render([]);
        expect(targets[2].fb.destroy).toHaveBeenCalledTimes(1);
        expect(targets[6].fb.destroy).toHaveBeenCalledTimes(1);
    });

    it.each([1279, 1281])('covers all %i columns with a full-resolution neighbor in either order', (width) => {
        const { pipe, render, targets } = createRenderer(deferred);
        const left = makeCamera(1);
        left.window.width = width;
        left.viewport.width = 0.5;
        const right = { ...left, viewport: { ...left.viewport, x: 0.5 }, screenScale: 0.75 };
        for (const swapped of [false, true]) {
            for (const reversed of [false, true]) {
                left.screenScale = swapped ? 0.5 : 1;
                right.screenScale = swapped ? 1 : 0.75;
                targets.length = 0;
                if (reversed) render(right, left);
                else render(left, right);
                const regions = targets.filter(t => t.fb === left.window.framebuffer).map(t => t.area).sort((a, b) => a.x - b.x);
                expect(regions).toHaveLength(2);
                expect(regions[0].x).toBe(0);
                expect(regions[0].width).toBe(regions[1].x);
                expect(regions[1].x + regions[1].width).toBe(width);
                expect(pipe.getCameraScalePass(swapped ? right : left)).toBeNull();
            }
        }
    });

    it.each(['effect', 'shader', 'PSO', 'VB', 'IB', 'IA', 'color', 'depth', 'framebuffer', 'binding'])('falls back before drawing on %s failure', (failure) => {
        const { pipe, render, device, calls, targets, pass } = createRenderer(deferred);
        switch (failure) {
        case 'effect':
            jest.spyOn(EffectAsset, 'get').mockReturnValueOnce(null);
            (Material.prototype.initialize as jest.Mock).mockImplementationOnce(initializeMaterial);
            break;
        case 'shader': jest.spyOn(pass, 'getShaderVariant').mockReturnValueOnce(null); break;
        case 'PSO': (PipelineStateManager.getOrCreatePipelineState as jest.Mock).mockReturnValueOnce(null); break;
        case 'binding': pass.descriptorSet.update.mockImplementationOnce(() => { throw new Error('bind failed'); }); break;
        case 'color': device.createTexture.mockReturnValueOnce(null); break;
        case 'VB': device.createBuffer.mockReturnValueOnce(null); break;
        case 'IB': device.createBuffer.mockReturnValueOnce({ update: jest.fn(), destroy: jest.fn() }).mockReturnValueOnce(null); break;
        case 'IA': device.createInputAssembler.mockReturnValueOnce(null); break;
        case 'depth': device.createTexture.mockReturnValueOnce({ destroy: jest.fn() }).mockReturnValueOnce(null); break;
        case 'framebuffer': device.createFramebuffer.mockReturnValueOnce({ isComplete: false, destroy: jest.fn() }); break;
        }
        const first = makeCamera();
        const next = makeCamera(0.75);
        render(first, next);
        expect(pipe.getCameraScalePass(first)).toBeNull();
        expect(targets[0].area).toMatchObject({ width: 1280, height: 960 });
        expect(calls).toEqual(['window', 'ui', 'end', 'offscreen', 'ui', 'end', 'window', 'copy', 'end']);
        expect(pipe.getCameraScalePass(next).area.width).toBe(960);
        if (failure === 'binding') expect(device.createFramebuffer.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
        if (failure === 'IB' || failure === 'IA') expect(device.createBuffer.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
        if (['depth', 'framebuffer', 'binding'].includes(failure)) expect(device.createTexture.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
    });
});

// Compile real engine shaders against a driver that fails after returning valid JS objects.
describe.each([WebGLShader, WebGL2Shader])('%p copy shader', (ShaderClass) => {
    it.each(['compile', 'link', 'createShader', 'createProgram'])('falls back on %s failure before caching a PSO', (failure) => {
        const { render, pass, pipe, calls, device } = createRenderer(false);
        const gl = {
            createShader: jest.fn().mockReturnValueOnce({}).mockReturnValue(failure === 'createShader' ? null : {}),
            shaderSource: jest.fn(), compileShader: jest.fn(), deleteShader: jest.fn(),
            getShaderParameter: jest.fn().mockReturnValueOnce(true).mockReturnValue(failure !== 'compile'),
            getShaderInfoLog: () => 'test compile failure',
            createProgram: jest.fn(() => (failure === 'createProgram' ? null : {})),
            attachShader: jest.fn(), detachShader: jest.fn(), linkProgram: jest.fn(), deleteProgram: jest.fn(),
            getProgramParameter: () => false, getProgramInfoLog: () => 'test link failure',
        };
        const driver = { gl, stateCache: {}, extensions: { destroyShadersImmediately: false }, getStateCache: () => ({}) };
        if (ShaderClass === WebGLShader) {
            jest.spyOn(WebGLDeviceManager, 'instance', 'get').mockReturnValue(driver as any);
        } else {
            jest.spyOn(WebGL2DeviceManager, 'instance', 'get').mockReturnValue(driver as any);
        }
        const shader = new ShaderClass();
        shader.initialize(new ShaderInfo('legacy-camera-copy', [
            new ShaderStage(ShaderStageFlagBit.VERTEX, 'vertex'),
            new ShaderStage(ShaderStageFlagBit.FRAGMENT, 'fragment'),
        ]));
        jest.spyOn(pass, 'getShaderVariant').mockReturnValue(shader);
        const camera = makeCamera();
        render(camera);
        render(camera);
        expect(pipe.getCameraScalePass(camera)).toBeNull();
        expect(calls).toEqual(['window', 'ui', 'end', 'window', 'ui', 'end']);
        expect(device.createTexture).not.toHaveBeenCalled();
        expect(PipelineStateManager.getOrCreatePipelineState).not.toHaveBeenCalled();
        expect(gl.createShader).toHaveBeenCalledTimes(2);
        expect(gl.deleteShader).toHaveBeenCalledTimes(failure === 'createShader' ? 1 : 2);
        expect(gl.deleteProgram).toHaveBeenCalledTimes(failure === 'link' ? 1 : 0);
    });
});

// A WebGL device may return a non-null engine object even if the driver returned a null handle.
describe.each([false, true])('legacy copy allocations (WebGL2=%s)', (webgl2) => {
    function mockDriver (gl: object) {
        const cache = { glFramebuffer: null };
        const driver = { gl, extensions: {}, memoryStatus: { bufferSize: 0 }, stateCache: cache, getStateCache: () => cache };
        if (webgl2) {
            jest.spyOn(WebGL2DeviceManager, 'instance', 'get').mockReturnValue(driver as any);
        } else {
            jest.spyOn(WebGLDeviceManager, 'instance', 'get').mockReturnValue(driver as any);
        }
        return driver;
    }

    it.each(['VB', 'IB'])('rejects an absent %s handle and releases any existing buffer', (failure) => {
        const { render, device, calls } = createRenderer(false);
        const gl = {
            createBuffer: jest.fn().mockReturnValue(null), deleteBuffer: jest.fn(),
            bindBuffer: jest.fn(), bufferData: jest.fn(), bufferSubData: jest.fn(),
        };
        if (failure === 'IB') gl.createBuffer.mockReturnValueOnce({});
        const driver = mockDriver(gl);
        device.createBuffer.mockImplementation(((info) => {
            const buffer = webgl2 ? new WebGL2Buffer() : new WebGLBuffer();
            buffer.initialize(info);
            return buffer;
        }) as any);
        render(makeCamera());
        expect(gl.createBuffer).toHaveBeenCalledTimes(failure === 'IB' ? 2 : 1);
        expect(gl.deleteBuffer).toHaveBeenCalledTimes(failure === 'IB' ? 1 : 0);
        expect(driver.memoryStatus.bufferSize).toBe(0);
        expect(device.createInputAssembler).not.toHaveBeenCalled();
        expect(calls).toEqual(['window', 'ui', 'end']);
    });

    it('rejects a missing depth attachment even when the driver reports a complete color framebuffer', () => {
        const gl = {
            createFramebuffer: () => ({}), bindFramebuffer: jest.fn(), framebufferTexture2D: jest.fn(),
            framebufferRenderbuffer: jest.fn(), drawBuffers: jest.fn(), checkFramebufferStatus: () => 0x8CD5,
        };
        const driver = mockDriver(gl);
        const color = { width: 4, height: 4, glTexture: {} };
        const depth = { width: 4, height: 4, format: Format.DEPTH_STENCIL, glTexture: null, glRenderbuffer: null };
        const complete = webgl2
            ? WebGL2CmdFuncCreateFramebuffer(driver as any, {
                gpuColorViews: [{ gpuTexture: color, baseLevel: 0 }],
                gpuDepthStencilView: { gpuTexture: depth, baseLevel: 0 },
            } as any)
            : WebGLCmdFuncCreateFramebuffer(driver as any, { gpuColorTextures: [color], gpuDepthStencilTexture: depth } as any);
        expect(complete).toBe(false);
        expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(0x8D40, null);
    });
});
