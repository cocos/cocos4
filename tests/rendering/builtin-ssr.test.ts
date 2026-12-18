import { geometry, gfx, Layers, Material, renderer, Vec3 } from '../../exports/base';
import type { BasicPipeline, PipelineBuilder } from '../../cocos/rendering/custom/pipeline';
import { ResourceResidency, SceneFlags } from '../../cocos/rendering/custom/types';
import '../../editor/assets/default_renderpipeline/builtin-pipeline';
import { BuiltinDepthOfFieldPass } from '../../editor/assets/default_renderpipeline/builtin-dof-pass';
import { fillRequiredPipelineSettings, makePipelineSettings, PipelineSettings } from '../../editor/assets/default_renderpipeline/builtin-pipeline-types';

jest.mock('cc/env', () => jest.requireActual('../constants-for-test') as object, { virtual: true });
jest.mock('cc', () => ({
    ...jest.requireActual('../../exports/base') as object,
    PipelineEventType: jest.requireActual('../../cocos/rendering/pipeline-event').PipelineEventType,
    pipeline: { supportsR32FloatTexture: (): boolean => true },
    rendering: {
        ...jest.requireActual('../../cocos/rendering/custom/types') as object,
        setCustomPipeline: jest.fn(),
        INVALID_ID: 0xffffffff,
        getPassID: (name: string): number => (name === 'cc-ssr' ? 1 : 0),
        getPhaseID: (pass: number, phase: string): number => (pass === 1 && phase === 'ssr-receiver' ? 2 : 0xffffffff),
    },
}), { virtual: true });

const clear = gfx.ClearFlagBit.COLOR | gfx.ClearFlagBit.DEPTH_STENCIL;
const ssrInputs = ['cc-ssr/ssrSceneColor', 'cc-ssr/ssrSceneDepth'];

class TestCamera {
    window = { renderWindowId: 7, width: 480, height: 320, colorName: 'Window', depthStencilName: 'Depth', swapchain: {} };
    cameraUsage = renderer.scene.CameraUsage.GAME;
    visibility = Layers.Enum.DEFAULT;
    pipelineSettings = makePipelineSettings();
    viewport = new gfx.Rect(0, 0, 1, 1);
    clearFlag = clear;
    clearColor = new gfx.Color();
    frustum = new geometry.Frustum();
    node = { worldMatrix: {} };
    scene;

    constructor (scale = 1, samples = gfx.SampleCount.X4, numLights = 0) {
        const settings = this.pipelineSettings;
        settings.ssr.enabled = true;
        settings.msaa.enabled = samples > 1;
        settings.msaa.sampleCount = samples;
        settings.enableShadingScale = true;
        settings.shadingScale = scale;
        const spotLights = Array.from({ length: numLights }, (_, i) => ({
            position: new Vec3(i, 0, 0), range: 10, shadowEnabled: true,
        }));
        this.scene = { spotLights, sphereLights: [], pointLights: [], rangedDirLights: [], batches: [{ visFlags: Layers.Enum.UI_2D }] };
    }
}

interface Frame {
    inputs: string[];
    lights: unknown[];
    colors: string[];
    opaqueDraws: number;
    ui: { layout: string; width: number; flags: SceneFlags }[];
}

function makePipeline (camera: TestCamera): {
    targets: Map<string, number[]>;
    addTexture: jest.MockedFunction<BasicPipeline['addTexture']>;
    setCopyRect: jest.Mock;
    frame: (...others: TestCamera[]) => Frame;
} {
    const { rendering } = jest.requireMock('cc');
    const builder: PipelineBuilder = rendering.setCustomPipeline.mock.calls[0][1];
    Object.assign(builder, { _initialized: true }); // Skip material loading only.
    const targets = new Map<string, number[]>();
    const register = (name: string, format: gfx.Format, w: number, h: number): void => {
        targets.set(name, [w, h, 1]);
    };
    const resolved = new Set<string>();
    const inputs: string[] = [];
    const lights: unknown[] = [];
    const colors: string[] = [];
    const ui: Frame['ui'] = [];
    const setCopyRect = jest.fn();
    let opaqueDraws = 0;
    const pass = (w: number, h: number, layout: string, samples = 1): object => {
        const attach = (name: string): void => expect(targets.get(name)).toEqual([w, h, samples]);
        const resolve = (name: string, output: string): void => {
            attach(name);
            expect(targets.get(output)).toEqual([w, h, 1]);
            resolved.add(output);
        };
        return {
            addRenderTarget (name: string): void {
                attach(name);
                if (samples > 1) colors.push(name);
            },
            addDepthStencil: attach,
            resolveRenderTarget: resolve,
            resolveDepthStencil: resolve,
            setViewport: jest.fn(),
            setMat4: jest.fn(),
            setVec4: layout === 'cc-tone-mapping' ? setCopyRect : jest.fn(),
            addTexture (name: string, slot: string): void {
                expect(targets.has(name)).toBe(true);
                if (slot === 'ssrSceneColor' || slot === 'ssrSceneDepth') {
                    expect(targets.get(name)).toEqual([w, h, 1]);
                    if (samples > 1) expect(resolved).toContain(name);
                    inputs.push(`${layout}/${slot}`);
                }
            },
            addQueue: (_hint: number, phase = 'default'): object => ({
                setViewport: jest.fn(),
                addFullscreenQuad: jest.fn(),
                addCameraQuad: jest.fn(),
                addScene (_camera: unknown, flags: SceneFlags, light: unknown): object {
                    if (phase === 'default' && (flags & SceneFlags.OPAQUE)) ++opaqueDraws;
                    if (phase === 'forward-add') lights.push(light);
                    if (flags & SceneFlags.UI) ui.push({ layout, width: w, flags });
                    return { useLightFrustum: jest.fn() };
                },
            }),
        };
    };
    const addTexture = jest.fn((...args: Parameters<BasicPipeline['addTexture']>) => {
        const [name, , , w, h, , , , samples, , residency] = args;
        expect(residency).toBe(name.startsWith('SsrMsaa') ? ResourceResidency.MANAGED : ResourceResidency.MEMORYLESS);
        targets.set(name, [w, h, samples]);
        return targets.size;
    });
    const ppl = {
        device: {
            gfxAPI: gfx.API.WEBGL2,
            gl: { RGBA8: 1, DEPTH24_STENCIL8: 2, getInternalformatParameter: () => [4, 2] },
            capabilities: { clipSpaceMinZ: -1, clipSpaceSignY: 1, screenSpaceSignY: 1 },
            getFormatFeatures: () => gfx.FormatFeatureBit.SAMPLED_TEXTURE | gfx.FormatFeatureBit.LINEAR_FILTER,
        },
        pipelineSceneData: { shadows: { enabled: false, size: { x: 512, y: 512 } }, postSettings: { toneMappingType: 1 } },
        shadingScale: 1,
        getMacroBool: () => false,
        addRenderWindow (name: string, format: gfx.Format, w: number, h: number, window: renderer.RenderWindow): void {
            register(name, format, w, h);
            register(window.depthStencilName, gfx.Format.DEPTH_STENCIL, w, h);
        },
        addRenderTarget: register,
        addDepthStencil: register,
        addTexture,
        setVec4: jest.fn(),
        addRenderPass: pass,
        addMultisampleRenderPass: (w: number, h: number, n: number, q: number, layout: string): object => pass(w, h, layout, n),
    } as unknown as BasicPipeline;

    const first = camera as unknown as renderer.scene.Camera;
    builder.windowResize!(ppl, first.window, first, first.window.width, first.window.height);
    return {
        targets,
        addTexture,
        setCopyRect,
        frame (...others: TestCamera[]): Frame {
            resolved.clear();
            inputs.length = lights.length = colors.length = ui.length = opaqueDraws = 0;
            builder.setup([camera, ...others] as unknown as renderer.scene.Camera[], ppl);
            return { inputs, lights, colors: [...new Set(colors)], opaqueDraws, ui };
        },
    };
}

describe('Builtin forward SSR', () => {
    test('accepts legacy settings without SSR and restores disabled defaults', () => {
        const { ssr, ...legacy } = makePipelineSettings();
        const settings: PipelineSettings = legacy;
        expect(settings.ssr).toBeUndefined();
        fillRequiredPipelineSettings(settings);
        expect(settings.ssr).toEqual(ssr);
        expect(settings.ssr.enabled).toBe(false);
        expect(settings.ssr).not.toBe(ssr);
    });

    test.each([gfx.SampleCount.X1, gfx.SampleCount.X4])('isolates SSR inputs and preserves both spotlights at %ix', (samples) => {
        const camera = new TestCamera(1, samples, 2);
        const { frame, setCopyRect } = makePipeline(camera);
        const { inputs, lights, opaqueDraws } = frame();
        expect(opaqueDraws).toBe(1);
        expect(inputs.sort()).toEqual(ssrInputs);
        expect(lights).toEqual(camera.scene.spotLights);
        // Only the single-sample path needs an opaque color copy before the final window copy.
        expect(setCopyRect).toHaveBeenCalledTimes(samples === 1 ? 2 : 1);
        expect(setCopyRect).toHaveBeenCalledWith('uvRect', expect.objectContaining({ x: 1, y: 1, z: 0, w: 0 }));
    });

    test.each(['viewport', 'clear', 'intensity', 'DOF'])('restores SSR + MSAA after changing %s without resizing', (mode) => {
        const camera = new TestCamera();
        const dof = new BuiltinDepthOfFieldPass();
        dof.dofMaterial = { passes: [{}, {}] } as Material;
        dof.dofEnable = mode === 'DOF';
        Object.assign(camera.pipelineSettings, { _passes: [dof] });
        if (mode === 'viewport') camera.viewport.width = 0.5;
        if (mode === 'clear') camera.clearFlag = gfx.ClearFlagBit.DEPTH;
        if (mode === 'intensity') camera.pipelineSettings.ssr.intensity = 0;
        const { frame } = makePipeline(camera);
        const before = frame();
        expect(before.inputs.sort()).toEqual(mode === 'DOF' ? ssrInputs : []);
        expect(before.colors).not.toContain('SsrMsaaRadiance7_x4');
        camera.viewport.width = 1;
        camera.clearFlag = clear;
        camera.pipelineSettings.ssr.intensity = 1;
        dof.dofEnable = false;
        expect(frame()).toMatchObject({ inputs: ssrInputs, colors: ['SsrMsaaRadiance7_x4'], opaqueDraws: 1 });
    });

    test('switches between regular and SSR MSAA at the same sample count without resizing', () => {
        const camera = new TestCamera();
        // Keep WebGL2 MSAA offscreen even while SSR is disabled.
        camera.pipelineSettings.fxaa.enabled = true;
        camera.pipelineSettings.fxaa.material = new Material();
        const { frame, targets, addTexture } = makePipeline(camera);
        for (const enabled of [false, true, false, true]) {
            camera.pipelineSettings.ssr.enabled = enabled;
            const name = enabled ? 'SsrMsaaRadiance7_x4' : 'MsaaRadiance7_x4';
            expect(frame()).toMatchObject({ inputs: enabled ? ssrInputs : [], colors: [name], opaqueDraws: 1 });
            expect(targets.get(name)).toEqual([480, 320, 4]);
        }
        expect(addTexture).toHaveBeenCalledTimes(4); // One color/depth pair per path.
    });

    test.each([1, 0.5])('draws visible LDR UI once in a default pass with SSR at scale %s', (scale) => {
        const camera = new TestCamera(scale);
        camera.visibility |= Layers.Enum.UI_2D;
        const { inputs, ui } = makePipeline(camera).frame();
        expect(inputs).toEqual(ssrInputs);
        const flags = scale === 1 ? SceneFlags.UI : SceneFlags.UI | SceneFlags.BLEND;
        expect(ui).toEqual([{ layout: 'default', width: 480 * scale, flags }]);
    });

    test('shares compatible attachments and updates scaled slots across cameras and frames', () => {
        const camera = new TestCamera();
        const cameras = [new TestCamera(0.5), new TestCamera(0.75, gfx.SampleCount.X2), new TestCamera()];
        for (const other of cameras) other.window = camera.window;
        const { frame, targets, addTexture } = makePipeline(camera);
        expect(addTexture).not.toHaveBeenCalled();
        expect(frame(...cameras).colors).toEqual(['SsrMsaaRadiance7_x4', 'SsrMsaaRadiance7_0_x4', 'SsrMsaaRadiance7_1_x2']);
        expect(addTexture).toHaveBeenCalledTimes(6); // Both native-size cameras share a pair.
        expect(targets.get('SsrMsaaRadiance7_0_x4')).toEqual([240, 160, 4]);
        expect(targets.get('SsrMsaaRadiance7_1_x2')).toEqual([360, 240, 2]);
        addTexture.mockClear();
        frame(...cameras);
        expect(addTexture).not.toHaveBeenCalled();
        cameras[0].pipelineSettings.shadingScale = 0.75;
        cameras[1].pipelineSettings.msaa.sampleCount = gfx.SampleCount.X4;
        frame(...cameras);
        expect(targets.get('SsrMsaaRadiance7_0_x4')).toEqual([360, 240, 4]);
        expect(targets.get('SsrMsaaRadiance7_1_x4')).toEqual([360, 240, 4]);
    });
});
