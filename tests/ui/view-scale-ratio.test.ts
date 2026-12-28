import { Rect, screen, Size } from '../../cocos/core';
import { UITransform } from '../../cocos/2d/framework/ui-transform';
import { Canvas } from '../../cocos/2d/framework/canvas';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Camera } from '../../cocos/misc/camera-component';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';
import { director } from '../../cocos/game/director';
import { ResolutionPolicy, toPixelSpace, toUISpace, view, View } from '../../cocos/ui/view';
import { Widget } from '../../cocos/ui/widget';
import { widgetManager } from '../../cocos/ui/widget-manager';

const DESIGN_W = 1080;
const DESIGN_H = 1920;

function mockWindowSize (width: number, height: number): void {
    jest.spyOn(screen, 'windowSize', 'get').mockReturnValue(new Size(width, height));
}

function initBatcher (): void {
    // @ts-expect-error the batcher is required by Canvas.onEnable in the headless test environment
    director.root!._batcher = new Batcher2D(director.root!);
}

function createSceneCanvas (name: string): { node: Node; canvas: Canvas; camera: Camera } {
    const scene = new Scene(name);
    director.runSceneImmediate(scene);

    const node = new Node('Canvas');
    scene.addChild(node);
    node.addComponent(UITransform);
    const canvas = node.addComponent(Canvas) as Canvas;

    const camNode = new Node('UICamera');
    camNode.parent = node;
    const camera = camNode.addComponent(Camera) as Camera;
    canvas.cameraComponent = camera;
    (canvas as unknown as { _onResizeCamera(): void })._onResizeCamera();

    return { node, canvas, camera };
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('scale ratio keeps UI lengths exact', () => {
    test('FIXED_HEIGHT: the fitted axis equals the design size instead of 1919.9999999999998', () => {
        mockWindowSize(1532, 1532); // the viewport from the packaged-editor report
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);

        const visible = view.getVisibleSize();
        expect(visible.height).toBe(1920);
        expect(visible.width).toBe(1920); // adapted axis, exactly representable

        const pixel = view.getVisibleSizeInPixel();
        expect(pixel.width).toBe(1532); // the round trip back to pixels stays exact
        expect(pixel.height).toBe(1532);

        // the rounded scale is untouched, it is only no longer used for the conversion
        expect(view.getScaleY()).toBe(1532 / 1920);
    });

    test('FIXED_HEIGHT: the canvas camera keeps 960 instead of 959.9999999999999', () => {
        mockWindowSize(1532, 1532);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);
        initBatcher();

        const { camera } = createSceneCanvas('ratio-camera-fixed-height');
        expect(camera.orthoHeight).toBe(960);
    });

    test('FIXED_WIDTH: both axes are exact', () => {
        mockWindowSize(1024, 768);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_WIDTH);
        initBatcher();

        const visible = view.getVisibleSize();
        expect(visible.width).toBe(1080);
        expect(visible.height).toBe(810);

        const { camera } = createSceneCanvas('ratio-camera-fixed-width');
        expect(camera.orthoHeight).toBe(405);
    });

    test('SHOW_ALL: the visible size equals the design resolution', () => {
        mockWindowSize(1024, 768);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.SHOW_ALL);

        const visible = view.getVisibleSize();
        expect(visible.width).toBe(1080);
        expect(visible.height).toBe(1920);
    });

    test('SHOW_ALL: a 1600x1200 viewport keeps a 960x640 design exact (not 640.0000000000001)', () => {
        // The pixel content height of this viewport is 1066.6666666666667, converting it
        // back through the ratio used to yield 640.0000000000001.
        mockWindowSize(1600, 1200);
        view.setDesignResolutionSize(960, 640, ResolutionPolicy.SHOW_ALL);

        const visible = view.getVisibleSize();
        expect(visible.width).toBe(960);
        expect(visible.height).toBe(640);
        // the pixel space still reports the real (fractional) viewport
        expect(view.getVisibleSizeInPixel().height).toBe(1066.6666666666667);
    });

    test('SHOW_ALL: the visible size stays exact for a sweep of viewports', () => {
        const spy = jest.spyOn(screen, 'windowSize', 'get');
        const viewports: [number, number][] = [
            [800, 600], [802, 600], [960, 640], [1024, 768], [1280, 720], [1280, 800],
            [1366, 768], [1440, 900], [1532, 1532], [1600, 900], [1600, 1200],
            [1920, 1080], [2048, 1536], [2560, 1440],
        ];
        for (const [w, h] of viewports) {
            spy.mockReturnValue(new Size(w, h));
            view.setDesignResolutionSize(960, 640, ResolutionPolicy.SHOW_ALL);
            const visible = view.getVisibleSize();
            expect([w, h, visible.width]).toEqual([w, h, 960]);
            expect([w, h, visible.height]).toEqual([w, h, 640]);
        }
    });

    test('EXACT_FIT: the visible size equals the design resolution', () => {
        mockWindowSize(1024, 768);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.EXACT_FIT);

        const visible = view.getVisibleSize();
        expect(visible.width).toBe(1080);
        expect(visible.height).toBe(1920);
    });

    test('NO_BORDER: the visible size equals the design resolution while the content is cropped', () => {
        mockWindowSize(1024, 3840);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.NO_BORDER);

        const visible = view.getVisibleSize();
        expect(visible.width).toBe(1080);
        expect(visible.height).toBe(1920);
    });

    test('a custom strategy that does not report the visible size keeps the legacy conversion', () => {
        // `_buildResult()` has to stay usable for strategies written before the visible size
        // was part of `AdaptResult`: they get the viewport conversion, with its 1 ULP residue.
        mockWindowSize(1600, 1200);
        const ContentStrategy = ResolutionPolicy.ContentStrategy;
        class LegacyShowAll extends ContentStrategy {
            public apply (_view: View, design: Size) {
                const w = screen.windowSize.width;
                const h = screen.windowSize.height;
                const scale = w / design.width;
                // mimics the pre-existing strategies: the content height is `designH * scale`
                return this._buildResult(
                    w, h, w, design.height * scale,
                    { pixels: w, units: design.width },
                    { pixels: w, units: design.width },
                );
            }
        }
        const policy = new ResolutionPolicy(
            ResolutionPolicy.ContainerStrategy.EQUAL_TO_FRAME,
            new LegacyShowAll(),
        );
        view.setDesignResolutionSize(960, 640, policy);

        expect(view.getVisibleSize().height).toBe(640.0000000000001);
    });

    test('a custom strategy that returns only the viewport and the ratios keeps the legacy conversion', () => {
        // `apply()` documents its result as `{ratioX, ratioY, viewport}`, so a strategy written against
        // that contract builds the result itself and never reports the visible size.
        mockWindowSize(1600, 1200);
        const ContentStrategy = ResolutionPolicy.ContentStrategy;
        class HandBuiltShowAll extends ContentStrategy {
            public apply (_view: View, design: Size) {
                const w = screen.windowSize.width;
                const ratio = { pixels: w, units: design.width };
                return {
                    viewport: new Rect(0, 0, w, design.height * (w / design.width)),
                    ratioX: ratio,
                    ratioY: ratio,
                };
            }
        }
        const policy = new ResolutionPolicy(
            ResolutionPolicy.ContainerStrategy.EQUAL_TO_FRAME,
            new HandBuiltShowAll(),
        );
        view.setDesignResolutionSize(960, 640, policy);

        expect(view.getVisibleSize().width).toBe(960);
        expect(view.getVisibleSize().height).toBe(640.0000000000001);
    });

    test('the reported ratio converts lengths in both directions without error', () => {
        mockWindowSize(1532, 1532);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);

        const ratio = view.getRatioY();
        expect(ratio.pixels).toBe(1532);
        expect(ratio.units).toBe(1920);
        expect(toUISpace(1532, ratio)).toBe(1920);
        expect(toPixelSpace(1920, ratio)).toBe(1532);
    });

    test('EXACT_FIT: the derived scale factors stay bit-identical to the policy scale', () => {
        mockWindowSize(1024, 768);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.EXACT_FIT);

        // The scale is no longer stored, it is derived from the exact ratio on demand.
        expect(view.getScaleX()).toBe(1024 / 1080);
        expect(view.getScaleY()).toBe(768 / 1920);
    });

    test('setting the same resolution twice is idempotent', () => {
        mockWindowSize(1532, 1532);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);
        const first = { visible: view.getVisibleSize(), scale: view.getScaleY() };

        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);
        expect(view.getVisibleSize().width).toBe(first.visible.width);
        expect(view.getVisibleSize().height).toBe(first.visible.height);
        expect(view.getScaleY()).toBe(first.scale);
    });

    test('a root widget gets the exact canvas size and position', () => {
        mockWindowSize(1532, 1532);
        view.setDesignResolutionSize(DESIGN_W, DESIGN_H, ResolutionPolicy.FIXED_HEIGHT);
        initBatcher();

        const scene = new Scene('ratio-widget');
        director.runSceneImmediate(scene);

        const node = new Node('Canvas');
        scene.addChild(node);
        node.addComponent(UITransform);
        node.addComponent(Canvas);

        const widget = node.addComponent(Widget) as Widget;
        widget.isAlignLeft = true;
        widget.isAlignRight = true;
        widget.isAlignTop = true;
        widget.isAlignBottom = true;
        widget.left = 0;
        widget.right = 0;
        widget.top = 0;
        widget.bottom = 0;
        widgetManager.updateAlignment(node);

        const trans = node.getComponent(UITransform) as UITransform;
        expect(trans.width).toBe(1920);
        expect(trans.height).toBe(1920);
        expect(node.position.x).toBe(960);
        expect(node.position.y).toBe(960);
    });
});
