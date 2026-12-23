import { cclegacy, geometry, Mat4, Vec3, Vec4 } from '../../cocos/core';
import { API, Format, FormatFeatureBit, LoadOp, StoreOp } from '../../cocos/gfx';
import { LightType, PointLight, SphereLight, ShadowType, PCFType } from '../../cocos/render-scene/scene';
import { buildShadowPasses } from '../../cocos/rendering/custom/define';
import { UBOShadowEnum, supportsR32FloatTexture } from '../../cocos/rendering/define';
import { updateOmniLightShadowUBO } from '../../cocos/rendering/shadow/dual-paraboloid';
import { RenderShadowMapBatchedQueue } from '../../cocos/rendering/render-shadow-map-batched-queue';
import { RenderAdditiveLightQueue } from '../../cocos/rendering/render-additive-light-queue';
import { SceneCulling } from '../../cocos/rendering/custom/scene-culling';

describe('Double Parabolic Shadow', () => {
    afterEach(() => jest.restoreAllMocks());

    test.each([Format.R32F, Format.RGBA8])('Single Render Target with Two Hemispheres: Format %s', (format) => {
        const light = new PointLight();
        light.shadowEnabled = true;
        const queues: any[] = [];
        const pass = {
            setViewport: jest.fn(), addRenderTarget: jest.fn(), addDepthStencil: jest.fn(),
            addQueue: jest.fn(() => {
                const scene = { useLightFrustum: jest.fn() };
                const queue = { setViewport: jest.fn(), addScene: jest.fn(() => scene), scene };
                queues.push(queue);
                return queue;
            }),
        };
        const shadows = { enabled: true, type: ShadowType.ShadowMap, size: { x: 512, y: 512 }, maxReceived: 1 };
        const device = cclegacy.director.root.device;
        jest.spyOn(device, 'getFormatFeatures').mockReturnValue(format === Format.R32F
            ? FormatFeatureBit.RENDER_TARGET | FormatFeatureBit.SAMPLED_TEXTURE : FormatFeatureBit.NONE);
        jest.spyOn(device, 'gfxAPI', 'get').mockReturnValue(API.WEBGL2);
        jest.spyOn(device, 'capabilities', 'get').mockReturnValue({ ...device.capabilities, maxTextureSize: 1024 });
        const ppl = {
            device, pipelineSceneData: { shadows, validPunctualLights: [] },
            containsResource: jest.fn(() => false), addRenderTarget: jest.fn(), addDepthStencil: jest.fn(),
            updateRenderTarget: jest.fn(), updateDepthStencil: jest.fn(), addRenderPass: jest.fn(() => pass),
        };
        const camera = {
            node: { scene: { globals: { disableLightmap: false } } },
            scene: { mainLight: null, sphereLights: [], spotLights: [], pointLights: [light], rangedDirLights: [] },
            viewport: { x: 0, y: 0, width: 1, height: 1 }, clearColor: { w: 1 }, clearDepth: 1, clearStencil: 0,
        };
        jest.spyOn(geometry.intersect, 'sphereFrustum').mockReturnValue(1);
        // By the time of the second query, the resource had already been created by the first hemisphere.
        ppl.containsResource.mockReturnValueOnce(false).mockReturnValue(true);
        buildShadowPasses('Test', camera as any, ppl as any);
        expect(ppl.addRenderTarget).toHaveBeenCalledTimes(1);
        expect(ppl.addDepthStencil).toHaveBeenCalledTimes(1);
        expect(ppl.addRenderTarget.mock.calls[0][1]).toBe(format);
        expect(ppl.addRenderTarget.mock.calls[0].slice(2, 4)).toEqual([1024, 512]);
        expect(ppl.addRenderPass).toHaveBeenCalledTimes(1);
        expect(pass.addRenderTarget.mock.calls[0][1]).toBe(LoadOp.CLEAR);
        expect(pass.addDepthStencil.mock.calls[0][2]).toBe(StoreOp.DISCARD);
        expect(queues).toHaveLength(2);
        queues.forEach((queue, hemisphere) => {
            expect(queue.scene.useLightFrustum).toHaveBeenCalledWith(light, hemisphere);
            expect(queue.setViewport.mock.calls[0][0]).toMatchObject({ left: hemisphere * 512, width: 512, height: 512 });
        });
        expect(light.shadowMapEnabled).toBe(true);
        shadows.size.x = 513;
        ppl.updateRenderTarget.mockClear();
        buildShadowPasses('Test', camera as any, ppl as any);
        expect(light.shadowMapEnabled).toBe(false);
        expect(ppl.updateRenderTarget).not.toHaveBeenCalled();
        expect(ppl.addRenderPass).toHaveBeenCalledTimes(1);

        shadows.size.x = 512;
        shadows.maxReceived = 0;
        buildShadowPasses('Test', camera as any, ppl as any);
        expect(light.shadowMapEnabled).toBe(false);
    });

    test.each([PointLight, SphereLight])('Light Position, Hemisphere, and Radial Depth Parameters are Consistent: %p', (LightClass) => {
        const light = new LightClass();
        (light.position as Vec3).set(3, 5, 7);
        light.range = 20;
        light.shadowPcf = PCFType.SOFT_2X;
        light.shadowBias = 0.002;
        light.shadowNormalBias = 0.1;
        const data = new Float32Array(UBOShadowEnum.COUNT);
        updateOmniLightShadowUBO(data, light, 1, 256, 256, cclegacy.director.root.device);
        expect(data[UBOShadowEnum.SHADOW_LIGHT_PACKING_NBIAS_LEVEL_INFO_OFFSET + 1]).toBe(supportsR32FloatTexture(cclegacy.director.root.device) ? 0 : 1);
        const proj = UBOShadowEnum.SHADOW_PROJ_INFO_OFFSET;
        expect(data[proj + 1]).toBeCloseTo(1 / light.range, 6);
        expect(data[proj + 2]).toBe(1 / 512);
        expect(data[proj + 3]).toBe(1 / 256);
        const view = UBOShadowEnum.MAT_LIGHT_VIEW_OFFSET;
        expect(Array.from(data.slice(view + 12, view + 15))).toEqual([-3, -5, -7]);
        expect(data[UBOShadowEnum.SHADOW_LIGHT_PACKING_NBIAS_LEVEL_INFO_OFFSET + 3]).toBe(1);
        expect(data[UBOShadowEnum.SHADOW_NEAR_FAR_LINEAR_SATURATION_INFO_OFFSET + 1]).toBe(20);
        expect(Array.from(data.slice(UBOShadowEnum.SHADOW_WIDTH_HEIGHT_PCF_BIAS_INFO_OFFSET,
            UBOShadowEnum.SHADOW_WIDTH_HEIGHT_PCF_BIAS_INFO_OFFSET + 3))).toEqual([512, 256, PCFType.SOFT_2X]);
    });

    test('Casters do not depend on the main cameras visibility list, objects crossing hemispheres enter twice, and out-of-range objects are culled', () => {
        const light = new PointLight();
        light.shadowEnabled = true;
        light.range = 10;
        geometry.AABB.set(light.aabb, 0, 0, 0, 10, 10, 10);
        const model = (z: number) => ({
            enabled: true, castShadow: true, node: { layer: 1 },
            worldBounds: new geometry.AABB(0, 0, z, 1, 1, 1),
        });
        const front = model(4), back = model(-4), seam = model(0), outside = model(30);
        const queue = new RenderShadowMapBatchedQueue({
            pipelineSceneData: { shadows: { enabled: true, type: ShadowType.ShadowMap } },
        } as any);
        const add = jest.spyOn(queue as any, 'add').mockImplementation(() => {});
        const camera = { scene: { models: [front, back, seam, outside] } };
        queue.gatherLightPasses(camera as any, light, {} as any, 0);
        expect(add.mock.calls.map((call) => call[0])).toEqual([front, seam]);
        add.mockClear();
        queue.gatherLightPasses(camera as any, light, {} as any, 1);
        expect(add.mock.calls.map((call) => call[0])).toEqual([back, seam]);
    });

    test('When blending point, sphere, and spot lights, each light is bound to its own shadow texture.', () => {
        const point = new PointLight();
        const sphere = new SphereLight();
        point.shadowMapEnabled = sphere.shadowMapEnabled = true;
        const spot = { type: LightType.SPOT, node: { getWorldMatrix: () => new Mat4() }, angle: 1, range: 10 };
        const lights = [point, sphere, spot];
        const textures = lights.map(() => ({}));
        const sets = lights.map(() => ({ bindTexture: jest.fn(), getBuffer: jest.fn(), update: jest.fn() }));
        const manager = {
            bindTexture: jest.fn(),
            getOrCreateDescriptorSet: (light) => sets[lights.indexOf(light)],
        };
        const device = cclegacy.director.root.device;
        const queue = Object.create(RenderAdditiveLightQueue.prototype) as any;
        queue._device = device;
        queue._shadowUBO = new Float32Array(UBOShadowEnum.COUNT);
        queue._pipeline = {
            device, globalDSManager: manager,
            pipelineSceneData: {
                shadows: { enabled: true, type: ShadowType.ShadowMap, size: { x: 512, y: 512 }, shadowColor: new Vec4() },
                validPunctualLights: lights,
                shadowFrameBufferMap: new Map(lights.map((light, i) => [light, { colorTextures: [textures[i]] }])),
            },
        };
        queue._updateLightDescriptorSet({ scene: { mainLight: null } }, { updateBuffer: jest.fn() });
        expect(manager.bindTexture).not.toHaveBeenCalled();
        sets.forEach((set, i) => expect(set.bindTexture).toHaveBeenCalledWith(6, textures[i]));
    });

    test('custom: When receiving light, exclude non-reused projection hemispheres and do not require the receiver to cast a shadow.', () => {
        const light = new PointLight();
        const front = { enabled: true, castShadow: true, node: { layer: 1 }, worldBounds: new geometry.AABB(0, 0, 4, 1, 1, 1) };
        const back = { enabled: true, castShadow: false, node: { layer: 1 }, worldBounds: new geometry.AABB(0, 0, -4, 1, 1, 1) };
        const scene = { models: [front, back], isCulledByLod: () => false };
        const camera = { visibility: 1, clearFlag: 0, frustum: {} };
        const sceneData = { light: { light, level: 0, probe: null }, camera };
        const culling = Object.create(SceneCulling.prototype) as SceneCulling;
        culling.frustumCullings = new Map();
        culling.frustumCullingResults = [];
        jest.spyOn(culling as any, 'collectCullingQueries').mockImplementation(() => {});
        jest.spyOn(culling as any, 'batchLightBoundsCulling').mockImplementation(() => {});
        jest.spyOn(culling as any, 'fillRenderQueues').mockImplementation(() => {});
        jest.spyOn(geometry.intersect, 'aabbFrustum').mockReturnValue(1);
        culling.frustumCullings.set(scene as any, {
            resultIndex: new Map([['Receive', 0]]),
            resultKeyIndex: new Map([['Receive', { sceneData, castShadows: false }]]),
        } as any);
        culling.frustumCullingResults.push([]);
        culling.buildRenderQueues({} as any, {} as any, {
            skybox: { enabled: false, model: null }, shadows: { type: ShadowType.ShadowMap },
        } as any);
        expect(culling.frustumCullingResults[0]).toEqual([front, back]);
    });
});
