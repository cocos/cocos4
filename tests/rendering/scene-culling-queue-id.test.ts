import { cclegacy, Vec3 } from '../../cocos/core';
import { director } from '../../cocos/game/director';
import { BatchingSchemes, RenderScene } from '../../cocos/render-scene';
import { Camera, LightType, Model } from '../../cocos/render-scene/scene';
import { resetPassMGState, rpMergeInfos } from '../../cocos/rendering/custom/define';
import { CullingFlags, RenderData, RenderGraph, RenderGraphValue, RenderQueue as RenderQueue0, SceneData } from '../../cocos/rendering/custom/render-graph';
import { SceneCulling } from '../../cocos/rendering/custom/scene-culling';
import { QueueHint, SceneFlags } from '../../cocos/rendering/custom/types';
import { RenderInstancingQueue, RenderQueue } from '../../cocos/rendering/custom/web-pipeline-types';

/** RenderQueue / SceneCulling constructors look up phase IDs through cclegacy.rendering. */
function withMockRendering<T> (create: () => T): T {
    const rendering = cclegacy.rendering;
    cclegacy.rendering = { getPassID: () => 0, getPhaseID: () => 0 };
    try {
        return create();
    } finally {
        cclegacy.rendering = rendering;
    }
}

function createSceneCulling (): SceneCulling {
    return withMockRendering(() => new SceneCulling());
}

function createMockModel (phaseID: number): Model {
    const pass = {
        phaseID,
        priority: 0,
        blendState: { targets: [{ blend: false }] },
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

function createPointLightSceneData (scene: RenderScene, camera: Camera): SceneData {
    return new SceneData(
        scene,
        camera,
        SceneFlags.OPAQUE,
        undefined,
        CullingFlags.CAMERA_FRUSTUM | CullingFlags.LIGHT_BOUNDS,
        { type: LightType.POINT } as any,
    );
}

/**
 * Runs `fn` and counts Map.prototype.clear() calls made on maps that were already empty.
 * Clearing a non-empty map is not counted, so the helper does not depend on unrelated clears.
 */
function countEmptyMapClears (fn: () => void): number {
    const originalClear = Map.prototype.clear;
    let count = 0;
    const spy = jest.spyOn(Map.prototype, 'clear').mockImplementation(function (this: Map<unknown, unknown>): void {
        if (this.size === 0) ++count;
        originalClear.call(this);
    });
    try {
        fn();
    } finally {
        spy.mockRestore();
    }
    return count;
}

describe('SceneCulling render queue IDs', () => {
    test('each render queue stores the culling and phase IDs it was created with', () => {
        const root = director.root!;
        const camera = new Camera(root.device);
        const graph = new RenderGraph();
        const culling = createSceneCulling();
        culling.renderGraph = graph;

        const frustumQueue = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 7), '', '', new RenderData(), true,
        );
        graph.addVertex(
            RenderGraphValue.Scene, new SceneData(new RenderScene(root), camera, SceneFlags.OPAQUE),
            '', '', new RenderData(), true, frustumQueue,
        );
        const lightQueue = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 11), '', '', new RenderData(), true,
        );
        graph.addVertex(
            RenderGraphValue.Scene, createPointLightSceneData(new RenderScene(root), camera),
            '', '', new RenderData(), true, lightQueue,
        );

        try {
            culling['collectCullingQueries'](graph);

            expect(culling.numRenderQueues).toBe(2);
            const [frustumRQ, lightRQ] = culling.renderQueues;
            expect([frustumRQ.frustumCullingID, frustumRQ.lightBoundsCullingID, frustumRQ.phaseLayoutID])
                .toEqual([0, 0xFFFFFFFF, 7]);
            expect([lightRQ.frustumCullingID, lightRQ.lightBoundsCullingID, lightRQ.phaseLayoutID])
                .toEqual([1, 0, 11]);
        } finally {
            culling.clear();
            graph.clear();
        }
    });

    test('fillRenderQueues reads models through the stored IDs', () => {
        const root = director.root!;
        const camera = new Camera(root.device);
        const emptyGraph = new RenderGraph();
        const graph = new RenderGraph();
        const culling = createSceneCulling();

        // buildRenderQueues initializes the module-level pipeline scene data used by fillRenderQueues.
        culling.buildRenderQueues(emptyGraph, null as any, { skybox: { model: null } } as any);
        culling.clear();
        culling.renderGraph = graph;

        const frustumQueue = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 7), '', '', new RenderData(), true,
        );
        graph.addVertex(
            RenderGraphValue.Scene, new SceneData(new RenderScene(root), camera, SceneFlags.OPAQUE),
            '', '', new RenderData(), true, frustumQueue,
        );
        const lightQueue = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 11), '', '', new RenderData(), true,
        );
        graph.addVertex(
            RenderGraphValue.Scene, createPointLightSceneData(new RenderScene(root), camera),
            '', '', new RenderData(), true, lightQueue,
        );

        try {
            culling['collectCullingQueries'](graph);
            const [frustumRQ, lightRQ] = culling.renderQueues;

            const frustumPhase7 = createMockModel(7);
            const lightBoundsPhase11 = createMockModel(11);
            culling.frustumCullingResults[0].push(frustumPhase7, createMockModel(11));
            culling.frustumCullingResults[1].push(createMockModel(11)); // must be ignored: queue 1 uses light-bounds results
            culling.lightBoundsCullingResults[0].instances.push(lightBoundsPhase11, createMockModel(7));

            culling['fillRenderQueues']();

            expect(frustumRQ.opaqueQueue.instances.map((i) => i.subModel)).toEqual([frustumPhase7.subModels[0]]);
            expect(lightRQ.opaqueQueue.instances.map((i) => i.subModel)).toEqual([lightBoundsPhase11.subModels[0]]);
        } finally {
            culling.clear();
            graph.clear();
            emptyGraph.clear();
        }
    });

    test('RenderQueue.update() resets the stored IDs', () => {
        const rq = withMockRendering(() => new RenderQueue());
        rq.frustumCullingID = 1;
        rq.lightBoundsCullingID = 2;
        rq.phaseLayoutID = 3;
        rq.update();
        expect([rq.frustumCullingID, rq.lightBoundsCullingID, rq.phaseLayoutID])
            .toEqual([0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF]);
    });
});

describe('Custom pipeline containers skip clear() on empty maps', () => {
    test('SceneCulling.clear() clears populated maps and skips empty ones', () => {
        const root = director.root!;
        const graph = new RenderGraph();
        const culling = createSceneCulling();
        culling.renderGraph = graph;
        const queue = graph.addVertex(
            RenderGraphValue.Queue, new RenderQueue0(QueueHint.RENDER_OPAQUE, 0), '', '', new RenderData(), true,
        );
        graph.addVertex(
            RenderGraphValue.Scene, createPointLightSceneData(new RenderScene(root), new Camera(root.device)),
            '', '', new RenderData(), true, queue,
        );

        try {
            culling['collectCullingQueries'](graph);
            culling.clear();
            expect(culling.frustumCullings.size).toBe(0);
            expect(culling.lightBoundsCullings.size).toBe(0);
            expect(culling.renderQueueIndex.size).toBe(0);
            expect(culling.renderQueueQueryIndex.size).toBe(0);

            expect(countEmptyMapClears(() => culling.clear())).toBe(0);
        } finally {
            culling.clear();
            graph.clear();
        }
    });

    test('pooled FrustumCulling / LightBoundsCulling drop stale entries on reuse', () => {
        const root = director.root!;
        const camera = new Camera(root.device);
        const graph = new RenderGraph();
        const culling = createSceneCulling();
        culling.renderGraph = graph;

        const firstScene = new RenderScene(root);
        const firstData = createPointLightSceneData(firstScene, camera);
        const first = graph.addVertex(RenderGraphValue.Scene, firstData, '', '', new RenderData(), true);
        culling['getOrCreateFrustumCulling'](first);
        culling['getOrCreateLightBoundsCulling'](firstData, 0);
        const pooledFrustum = culling.frustumCullings.get(firstScene)!;
        const pooledLight = culling.lightBoundsCullings.get(firstScene)!;
        const [staleFrustumKey] = pooledFrustum.resultIndex.keys();
        const [staleLightKey] = pooledLight.resultIndex.keys();

        try {
            // Next frame: the pooled objects are reused by another scene/camera (so the culling keys differ)
            // and must not keep the previous frame's keys.
            culling.clear();
            graph.clear();
            const secondScene = new RenderScene(root);
            const secondData = createPointLightSceneData(secondScene, new Camera(root.device));
            const second = graph.addVertex(RenderGraphValue.Scene, secondData, '', '', new RenderData(), true);

            expect(culling['getOrCreateFrustumCulling'](second)).toBe(0);
            expect(culling['getOrCreateLightBoundsCulling'](secondData, 0)).toBe(0);
            expect(culling.frustumCullings.get(secondScene)).toBe(pooledFrustum);
            expect(culling.lightBoundsCullings.get(secondScene)).toBe(pooledLight);
            expect(pooledFrustum.resultIndex.size).toBe(1);
            expect(pooledFrustum.resultIndex.has(staleFrustumKey)).toBe(false);
            expect(pooledFrustum.resultKeyIndex.has(staleFrustumKey)).toBe(false);
            expect(pooledLight.resultIndex.size).toBe(1);
            expect(pooledLight.resultIndex.has(staleLightKey)).toBe(false);
            expect(pooledLight.resultKeyIndex.has(staleLightKey)).toBe(false);

            // Already empty: update() must not clear again.
            pooledFrustum.update();
            pooledLight.update();
            expect(countEmptyMapClears(() => {
                pooledFrustum.update();
                pooledLight.update();
            })).toBe(0);
        } finally {
            culling.clear();
            graph.clear();
        }
    });

    test('RenderInstancingQueue.clear() skips an empty passInstances map', () => {
        const queue = new RenderInstancingQueue();
        queue.passInstances.set({} as any, 0);
        queue.clear();
        expect(queue.passInstances.size).toBe(0);
        expect(countEmptyMapClears(() => queue.clear())).toBe(0);
    });

    test('resetPassMGState() skips empty pass-merge maps', () => {
        rpMergeInfos.set({} as any, {} as any);
        resetPassMGState();
        expect(rpMergeInfos.size).toBe(0);
        expect(countEmptyMapClears(() => resetPassMGState())).toBe(0);
    });
});
