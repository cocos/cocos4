import { geometry, gfx, Layers, Material, renderer, Vec3 } from '../../exports/base';
import type { BasicPipeline, PipelineBuilder } from '../../cocos/rendering/custom/pipeline';
import { SceneFlags } from '../../cocos/rendering/custom/types';
import {
    BuiltinForwardPassBuilder, CameraConfigs, ForwardPassConfigs, PipelineConfigs,
} from '../../editor/assets/default_renderpipeline/builtin-pipeline';
import { makePipelineSettings } from '../../editor/assets/default_renderpipeline/builtin-pipeline-types';

jest.mock('cc/env', () => jest.requireActual('../constants-for-test') as object, { virtual: true });
jest.mock('cc', () => ({
    ...jest.requireActual('../../exports/base') as object,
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

function checkFrame ({ msaa = true, initialWidth = 1, initialClear = clear, numLights = 1, dof = false, intensity = 1 }): void {
    const builder = new BuiltinForwardPassBuilder();
    const configs = Object.assign(new PipelineConfigs(), {
        isWeb: true,
        isWebGL2: true,
        supportDepthSample: true,
        device: {
            gl: { RGBA8: 1, DEPTH24_STENCIL8: 2, getInternalformatParameter: () => [4] },
            capabilities: { clipSpaceMinZ: -1, clipSpaceSignY: 1, screenSpaceSignY: 1 },
        },
    });
    const view = new CameraConfigs() as CameraConfigs & ForwardPassConfigs;
    view.settings = makePipelineSettings();
    view.settings.ssr.enabled = true;
    view.settings.ssr.intensity = intensity;
    view.settings.msaa.enabled = msaa;
    view.enableStoreSceneDepth = dof;
    view.copyAndTonemapMaterial = new Material();
    view.colorName = 'Window';
    view.offscreenId = 1;
    const spotLights = Array.from({ length: numLights }, (_, i) => ({
        position: new Vec3(i, 0, 0), range: 10, shadowEnabled: true,
    }));
    const camera = {
        window: { renderWindowId: 1 },
        viewport: new gfx.Rect(0, 0, initialWidth, 1),
        clearFlag: initialClear,
        clearColor: new gfx.Color(),
        frustum: new geometry.Frustum(),
        scene: { spotLights, sphereLights: [], pointLights: [], rangedDirLights: [] },
    } as unknown as renderer.scene.Camera;

    // The outer pipeline registers the window and single-sample targets before calling the forward builder.
    const resources = new Set(['Window', 'Radiance0_1', 'Radiance1_1', 'SceneDepth_1']);
    const register = (name: string): Set<string> => resources.add(name);
    const attach = (name: string): void => expect(resources).toContain(name);
    const inputs: string[] = [];
    const lights: unknown[] = [];
    const setCopyRect = jest.fn();
    let opaqueDraws = 0;
    const pass = (layout: string): object => ({
        addRenderTarget: attach,
        addDepthStencil: attach,
        setViewport: jest.fn(),
        setVec4: layout === 'cc-tone-mapping' ? setCopyRect : jest.fn(),
        resolveRenderTarget: jest.fn(),
        resolveDepthStencil: jest.fn(),
        addTexture (name: string, slot: string): void {
            attach(name);
            if (slot === 'ssrSceneColor' || slot === 'ssrSceneDepth') {
                inputs.push(`${layout}/${slot}`);
            }
        },
        addQueue: (_hint: number, phase = 'default'): object => ({
            addFullscreenQuad: jest.fn(),
            addScene (_camera: unknown, flags: SceneFlags, light: unknown): object {
                if (phase === 'default' && (flags & SceneFlags.OPAQUE)) {
                    ++opaqueDraws;
                }
                if (phase === 'forward-add') {
                    lights.push(light);
                }
                return { useLightFrustum: jest.fn() };
            },
        }),
    });
    const ppl = {
        device: configs.device,
        pipelineSceneData: { shadows: { size: configs.shadowMapSize } },
        addRenderTarget: register,
        addDepthStencil: register,
        addTexture: register,
        setVec4: jest.fn(),
        addRenderPass: (w: number, h: number, layout: string): object => pass(layout),
        addMultisampleRenderPass: (w: number, h: number, n: number, q: number, layout: string): object => pass(layout),
    } as unknown as BasicPipeline;

    builder.configCamera(camera, configs, view);
    builder.windowResize(ppl, configs, view, camera.window, camera, 1, 1);
    if (initialWidth !== 1 || initialClear !== clear || dof || !intensity) {
        // A depth consumer only disables MSAA. The other conditions disable SSR itself.
        expect(dof ? view.enableMSAA : view.enableSSR).toBe(false);
        camera.viewport.width = 1;
        camera.clearFlag = clear;
        view.enableStoreSceneDepth = false;
        view.settings.ssr.intensity = 1;
        view.remainingPasses = 0;
        builder.configCamera(camera, configs, view);
    }
    builder.setup(ppl, configs, view, camera, { colorName: '', depthStencilName: '' });
    expect(view.enableSSR).toBe(true);
    expect(view.enableMSAA).toBe(msaa);
    expect(opaqueDraws).toBe(1);
    // The single-sample path copies opaque color before SSR. Both paths also copy to the window.
    expect(setCopyRect).toHaveBeenCalledTimes(msaa ? 1 : 2);
    expect(setCopyRect).toHaveBeenCalledWith('uvRect', view.uvRect);
    expect(lights).toEqual(spotLights);
    expect(inputs.sort()).toEqual(['cc-ssr/ssrSceneColor', 'cc-ssr/ssrSceneDepth']);
}

describe('Builtin forward SSR', () => {
    test('isolates scene inputs in the single-sample receiver pass', () => checkFrame({ msaa: false }));
    test('preserves both shadowed spotlights with MSAA', () => checkFrame({ numLights: 2 }));
    test('restores MSAA attachments when the viewport becomes full without resizing', () => checkFrame({ initialWidth: 0.5 }));
    test('restores MSAA attachments when color clearing resumes without resizing', () => checkFrame({ initialClear: gfx.ClearFlagBit.DEPTH }));
    test('restores MSAA attachments when DOF stops consuming depth', () => checkFrame({ dof: true }));
    test('restores MSAA attachments when SSR intensity increases from zero', () => checkFrame({ intensity: 0 }));

    test('shares compatible targets and isolates different SSR resolutions and sample counts on one window', () => {
        const { rendering } = jest.requireMock('cc');
        const builder: PipelineBuilder = rendering.setCustomPipeline.mock.calls[0][1];
        const window = { renderWindowId: 7, width: 480, height: 320 } as renderer.RenderWindow;
        const targets = new Map<string, number[]>();
        const ppl = {
            shadingScale: 1,
            device: {
                gfxAPI: gfx.API.WEBGL2,
                capabilities: {},
                getFormatFeatures: (): number => gfx.FormatFeatureBit.SAMPLED_TEXTURE | gfx.FormatFeatureBit.LINEAR_FILTER,
            },
            pipelineSceneData: { shadows: { size: { x: 1, y: 1 } }, postSettings: {} },
            getMacroBool: (): boolean => false,
            addRenderWindow: jest.fn(),
            addRenderTarget: jest.fn(),
            addDepthStencil: jest.fn(),
            addTexture: (...args: Parameters<BasicPipeline['addTexture']>): void => {
                const [name, , , width, height, , , , samples] = args;
                if (name.startsWith('SsrMsaaRadiance')) {
                    targets.set(name, [width, height, samples]);
                }
            },
        } as unknown as BasicPipeline;
        for (const [scale, samples] of [[1, 4], [0.5, 4], [0.5, 2], [1, 4]]) {
            const settings = makePipelineSettings();
            settings.ssr.enabled = true;
            settings.msaa.enabled = true;
            settings.enableShadingScale = true;
            settings.shadingScale = scale;
            settings.msaa.sampleCount = samples;
            const camera = {
                window, pipelineSettings: settings, viewport: new gfx.Rect(0, 0, 1, 1),
                visibility: Layers.Enum.DEFAULT, clearFlag: clear,
            } as unknown as renderer.scene.Camera;
            builder.windowResize!(ppl, window, camera, window.width, window.height);
        }
        expect([...targets.values()]).toEqual([[480, 320, 4], [240, 160, 4], [240, 160, 2]]);
    });
});
