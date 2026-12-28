import { scalableContainerManager } from '../../cocos/core/memop/scalable-container';
import { director } from '../../cocos/game/director';
import { Batcher2D, _setSorting2DCount } from '../../cocos/2d/renderer/batcher-2d';
import { Stage } from '../../cocos/2d/renderer/stencil-manager';
import { mockEnv } from '../utils/mock-cc-env';

function createMockChildNode (priority: number): any {
    const uiComp = {
        priority,
        color: { a: 255 },
        stencilStage: Stage.DISABLED,
        enabledInHierarchy: true,
        postUpdateAssembler: jest.fn(),
    };
    return {
        activeInHierarchy: true,
        visible: true,
        visibleInHierarchy: true,
        children: [],
        _static: false,
        _uiProps: {
            uiComp,
            localOpacity: 1,
            colorDirty: false,
            setOpacity: jest.fn(),
        },
    };
}

function createMockScreen (childCount: number, siblingIndex = 0): any {
    const children: any[] = [];
    for (let i = 0; i < childCount; ++i) {
        children.push(createMockChildNode(i % 4));
    }
    const rootNode = {
        activeInHierarchy: true,
        visible: true,
        visibleInHierarchy: true,
        siblingIndex,
        children,
        _static: false,
        _uiProps: {
            uiComp: null,
            localOpacity: 1,
            colorDirty: false,
            setOpacity: jest.fn(),
        },
    };
    return {
        enabledInHierarchy: true,
        node: rootNode,
        _getRenderScene: () => ({ addBatch: jest.fn() }),
    };
}

describe('Batcher2D sorting pool ownership and shrink timing', () => {
    afterEach(() => {
        _setSorting2DCount(0);
    });

    test('skips sorting pool allocation when USE_SORTING_2D is disabled', () => {
        const root = director.root!;
        const pools = (scalableContainerManager as any)._pools as unknown[];

        const disabledEnv = mockEnv('USE_SORTING_2D', false);
        let disabledDelta = 0;
        let disabledBatcher: Batcher2D | null = null;
        try {
            const before = pools.length;
            disabledBatcher = new Batcher2D(root);
            disabledDelta = pools.length - before;
            expect(disabledBatcher['_recordedRendererInfoPool']).toBeNull();
        } finally {
            disabledBatcher?.destroy();
            disabledEnv.restore();
        }

        const enabledEnv = mockEnv('USE_SORTING_2D', true);
        let enabledDelta = 0;
        let enabledBatcher: Batcher2D | null = null;
        try {
            const before = pools.length;
            enabledBatcher = new Batcher2D(root);
            enabledDelta = pools.length - before;
            expect(enabledBatcher['_recordedRendererInfoPool']).not.toBeNull();
        } finally {
            enabledBatcher?.destroy();
            enabledEnv.restore();
        }

        expect(enabledDelta).toBe(disabledDelta + 1);
    });

    test('owns an isolated sorting pool per Batcher2D instance and unregisters it on destroy', () => {
        const envGuard = mockEnv('USE_SORTING_2D', true);
        const root = director.root!;
        const batcherA = new Batcher2D(root);
        const batcherB = new Batcher2D(root);
        try {
            const poolA = batcherA['_recordedRendererInfoPool']!;
            const poolB = batcherB['_recordedRendererInfoPool']!;

            expect(poolA).not.toBeNull();
            expect(poolB).not.toBeNull();
            expect(poolA).not.toBe(poolB);
            expect(poolA._poolHandle).toBeGreaterThanOrEqual(0);
            expect(poolB._poolHandle).toBeGreaterThanOrEqual(0);

            batcherA['_recordUIRenderer']({ priority: 0 } as any, 1, false);
            expect(poolA.length).toBe(1);
            expect(poolB.length).toBe(0);

            batcherA.destroy();
            expect(poolA._poolHandle).toBe(-1);
            expect(poolA.data.length).toBe(0);
            expect(poolA.length).toBe(0);

            expect(poolB._poolHandle).toBeGreaterThanOrEqual(0);
            expect(poolB.data.length).toBe(128);
        } finally {
            batcherB.destroy();
            envGuard.restore();
        }
    });

    test('retains completed-frame pool capacity across periodic tryShrink without thrashing', () => {
        const envGuard = mockEnv('USE_SORTING_2D', true);
        const root = director.root!;
        const batcher = new Batcher2D(root);
        const handled: any[] = [];
        const handleSpy = jest.spyOn(batcher as any, '_handleUIRenderer').mockImplementation((render: any) => {
            handled.push(render);
        });
        const screen = createMockScreen(200);

        try {
            _setSorting2DCount(1);
            batcher.addScreen(screen);

            // Frame 1: grows pool from 128 -> 256 to hold 200 renderers
            batcher.update();
            const pool = batcher['_recordedRendererInfoPool']!;
            expect(handled.length).toBe(200);
            expect(pool.length).toBe(200);
            expect(pool.data.length).toBe(256);
            for (let i = 0; i < 200; ++i) {
                expect(pool.data[i].uiRenderer).toBeNull();
            }
            const frame1Slots = pool.data.slice(0, 256);

            // End-of-frame scalableContainerManager shrink check must observe completed-frame count (200)
            scalableContainerManager.tryShrink();
            expect(pool.data.length).toBe(256);
            expect(pool.length).toBe(200);

            // Frame 2: resets at start of update() and reuses the exact same pooled entries without reallocating
            handled.length = 0;
            batcher.update();
            expect(handled.length).toBe(200);
            expect(pool.length).toBe(200);
            expect(pool.data.length).toBe(256);
            for (let i = 0; i < 256; ++i) {
                expect(pool.data[i]).toBe(frame1Slots[i]);
            }
        } finally {
            handleSpy.mockRestore();
            batcher.destroy();
            envGuard.restore();
        }
    });

    test('shrinks pool capacity when active renderer count drops or sorting2DCount becomes 0', () => {
        const envGuard = mockEnv('USE_SORTING_2D', true);
        const root = director.root!;
        const batcher = new Batcher2D(root);
        const handleSpy = jest.spyOn(batcher as any, '_handleUIRenderer').mockImplementation(() => {});
        const screen = createMockScreen(200);

        try {
            _setSorting2DCount(1);
            batcher.addScreen(screen);

            // Grow to 256
            batcher.update();
            const pool = batcher['_recordedRendererInfoPool']!;
            expect(pool.data.length).toBe(256);
            expect(pool.length).toBe(200);

            // Drop to 10 renderers (< 256 >> 2 = 64) -> tryShrink reclaims half back to 128
            screen.node.children.length = 10;
            batcher.update();
            expect(pool.length).toBe(10);
            scalableContainerManager.tryShrink();
            expect(pool.data.length).toBe(128);

            // Grow to 256 again, then disable Sorting2D -> update() still resets count to 0 so tryShrink reclaims to 128
            for (let i = 10; i < 200; ++i) {
                screen.node.children.push(createMockChildNode(i % 4));
            }
            batcher.update();
            expect(pool.data.length).toBe(256);
            expect(pool.length).toBe(200);

            _setSorting2DCount(0);
            batcher.update();
            expect(pool.length).toBe(0);
            scalableContainerManager.tryShrink();
            expect(pool.data.length).toBe(128);
        } finally {
            handleSpy.mockRestore();
            batcher.destroy();
            envGuard.restore();
        }
    });

    test('accumulates pool usage across multiple screens in one frame and resets at next update start', () => {
        const envGuard = mockEnv('USE_SORTING_2D', true);
        const root = director.root!;
        const batcher = new Batcher2D(root);
        let handledCount = 0;
        const handleSpy = jest.spyOn(batcher as any, '_handleUIRenderer').mockImplementation(() => {
            handledCount++;
        });
        const screenA = createMockScreen(80, 0);
        const screenB = createMockScreen(80, 1);

        try {
            _setSorting2DCount(1);
            batcher.addScreen(screenA);
            batcher.addScreen(screenB);

            batcher.update();
            const pool = batcher['_recordedRendererInfoPool']!;
            expect(handledCount).toBe(160);
            expect(pool.length).toBe(160);
            expect(pool.data.length).toBe(256);

            scalableContainerManager.tryShrink();
            expect(pool.data.length).toBe(256);

            // Next frame resets at update() start rather than accumulating to 320
            handledCount = 0;
            batcher.update();
            expect(handledCount).toBe(160);
            expect(pool.length).toBe(160);
            expect(pool.data.length).toBe(256);
        } finally {
            handleSpy.mockRestore();
            batcher.destroy();
            envGuard.restore();
        }
    });
});
