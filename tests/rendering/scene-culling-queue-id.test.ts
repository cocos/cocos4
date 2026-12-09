import { cclegacy, Vec3 } from '../../cocos/core';
import { director } from '../../cocos/game/director';
import { BatchingSchemes, RenderScene } from '../../cocos/render-scene';
import { Camera, LightType, Model } from '../../cocos/render-scene/scene';
import { CullingFlags, RenderData, RenderGraph, RenderGraphValue, RenderQueue as RenderQueue0, SceneData } from '../../cocos/rendering/custom/render-graph';
import { SceneCulling } from '../../cocos/rendering/custom/scene-culling';
import { QueueHint, SceneFlags } from '../../cocos/rendering/custom/types';

function createSceneCulling (): SceneCulling {
    const rendering = cclegacy.rendering;
    cclegacy.rendering = { getPassID: () => 0, getPhaseID: () => 0 };
    try {
        return new SceneCulling();
    } finally {
        cclegacy.rendering = rendering;
    }
}

function createMockModel (phaseID: number, blend = false): Model {
    const pass = {
        phaseID,
        priority: 0,
        blendState: { targets: [{ blend }] },
        batchingScheme: BatchingSchemes.NONE,
    };
    const subModel = {
        priority: 0,
        passes: [pass],
        shaders: [{ typedID: phaseID }],
    };
    return {
        priority: 0,
        node: { worldPosition: new Vec3(0, 0, 0) },
        worldBounds: null,
        subModels: [subModel],
    } as unknown as Model;
}

describe('SceneCulling RenderQueue ID storage', () => {
    test('fillRenderQueues uses stored frustum, light-bounds, and phase IDs without iterating renderQueueIndex or splitting keys', () => {
        const root = director.root!;
        const frustumScene = new RenderScene(root);
        const lightScene = new RenderScene(root);
        const camera = new Camera(root.device);
        const emptyGraph = new RenderGraph();
        const graph = new RenderGraph();
        const culling = createSceneCulling();

        // Initialize module-scoped pSceneData via buildRenderQueues on an empty graph
        culling.buildRenderQueues(emptyGraph, null as any, { skybox: { model: null } } as any);
        culling.clear();
        culling.renderGraph = graph;

        const frustumQueueId = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 7), '', '', new RenderData(), true,
        );
        const frustumSceneId = graph.addVertex(
            RenderGraphValue.Scene,
            new SceneData(frustumScene, camera, SceneFlags.OPAQUE),
            '', '', new RenderData(), true, frustumQueueId,
        );

        const lightQueueId = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 11), '', '', new RenderData(), true,
        );
        const pointLight = { type: LightType.POINT } as any;
        const lightSceneData = new SceneData(
            lightScene,
            camera,
            SceneFlags.OPAQUE,
            undefined,
            CullingFlags.CAMERA_FRUSTUM | CullingFlags.LIGHT_BOUNDS,
            pointLight,
        );
        const lightSceneId = graph.addVertex(
            RenderGraphValue.Scene,
            lightSceneData,
            '', '', new RenderData(), true, lightQueueId,
        );

        expect(frustumSceneId).toBeGreaterThanOrEqual(0);
        expect(lightSceneId).toBeGreaterThanOrEqual(0);

        culling['collectCullingQueries'](graph);
        expect(culling.numRenderQueues).toBe(2);

        const frustumRQ = culling.renderQueues[0];
        expect(frustumRQ.frustumCullingID).toBe(0);
        expect(frustumRQ.lightBoundsCullingID).toBe(0xFFFFFFFF);
        expect(frustumRQ.phaseLayoutID).toBe(7);

        const lightRQ = culling.renderQueues[1];
        expect(lightRQ.frustumCullingID).toBe(1);
        expect(lightRQ.lightBoundsCullingID).toBe(0);
        expect(lightRQ.phaseLayoutID).toBe(11);

        const matchingFrustumModel = createMockModel(7, false);
        const wrongPhaseFrustumModel = createMockModel(11, false);
        const wrongFrustumOnlyModel = createMockModel(11, false);
        const matchingLightBoundsModel = createMockModel(11, false);
        const wrongPhaseLightBoundsModel = createMockModel(7, false);

        culling.frustumCullingResults[0].push(matchingFrustumModel, wrongPhaseFrustumModel);
        culling.frustumCullingResults[1].push(wrongFrustumOnlyModel);
        culling.lightBoundsCullingResults[0].instances.push(matchingLightBoundsModel, wrongPhaseLightBoundsModel);

        const iterSpy = jest.spyOn(culling.renderQueueIndex, Symbol.iterator);
        const splitSpy = jest.spyOn(String.prototype, 'split');
        try {
            culling['fillRenderQueues']();
            expect(iterSpy).not.toHaveBeenCalled();
            expect(splitSpy).not.toHaveBeenCalled();

            // Queue 0 reads from frustumCullingResults[0] and filters by phaseLayoutID 7
            expect(frustumRQ.opaqueQueue.instances.length).toBe(1);
            expect(frustumRQ.opaqueQueue.instances[0].subModel).toBe(matchingFrustumModel.subModels[0]);

            // Queue 1 reads from lightBoundsCullingResults[0] (not frustumCullingResults[1]) and filters by phaseLayoutID 11
            expect(lightRQ.opaqueQueue.instances.length).toBe(1);
            expect(lightRQ.opaqueQueue.instances[0].subModel).toBe(matchingLightBoundsModel.subModels[0]);

            // Resetting RenderQueue via update() restores ID sentinel values
            frustumRQ.update();
            expect(frustumRQ.frustumCullingID).toBe(0xFFFFFFFF);
            expect(frustumRQ.lightBoundsCullingID).toBe(0xFFFFFFFF);
            expect(frustumRQ.phaseLayoutID).toBe(0xFFFFFFFF);
        } finally {
            iterSpy.mockRestore();
            splitSpy.mockRestore();
            culling.clear();
            graph.clear();
            emptyGraph.clear();
        }
    });
});
