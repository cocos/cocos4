import '../../cocos/2d/world-ui/direct-surface';
import { Camera, CCObject, director, instantiate, Layers, Material, Node, Rect, Scene, Vec2, Vec3 } from '../../exports/base';
import { CompPrefabInfo, PrefabInfo, PrefabInstance } from '../../cocos/scene-graph/prefab/prefab-info';
import { applyPropertyOverrides, generateTargetMap } from '../../cocos/scene-graph/prefab/utils';
import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import { Canvas, Sprite, UITransform } from '../../cocos/2d';
import { Mask } from '../../cocos/2d/components/mask';
import { UISkew } from '../../cocos/2d/framework/ui-skew';
import { Graphics } from '../../exports/graphics';
import { Widget } from '../../cocos/ui/widget';
import '../../cocos/ui/widget-manager';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Stage } from '../../cocos/2d/renderer/stencil-manager';
import { pointerEventDispatcher } from '../../cocos/2d/event/pointer-event-dispatcher';
import { EventMouse } from '../../cocos/input/types/event/event-mouse';
import { EventTouch } from '../../cocos/input/types/event/event-touch';
import { Touch } from '../../cocos/input/types/touch';
import { CanvasSpace } from '../../cocos/2d/world-ui/canvas-root';
import { panelHit, worldTouchLocal } from '../../cocos/2d/world-ui/picking';
import { recordCanvas } from '../../cocos/2d/world-ui/record-canvas';
import { WorldCanvasStencil } from '../../cocos/2d/world-ui/world-canvas-stencil';
import { worldSurfaceOf } from '../../cocos/2d/world-ui/surface';
import {
    ColorAttachment, ComparisonFunc, DepthStencilAttachment, Format, FramebufferInfo, RenderPassInfo,
    SubpassInfo, TextureInfo, TextureType, TextureUsageBit,
} from '../../cocos/gfx';
import { RenderWindow } from '../../cocos/render-scene/core/render-window';
import { sceneCulling } from '../../cocos/rendering/scene-culling';
import { PipelineSceneData } from '../../cocos/rendering/pipeline-scene-data';
import { PipelineUBO } from '../../cocos/rendering/pipeline-ubo';
import { RenderQueue, transparentCompareFn } from '../../cocos/rendering/render-queue';

function stubDirectMaterial () {
    const origMatInit = Material.prototype.initialize;
    return jest.spyOn(Material.prototype, 'initialize').mockImplementation(function (this: Material, info) {
        if (info?.effectName === 'builtin-unlit' && info.technique === 1) {
            return origMatInit.call(this, { ...info, technique: 0 });
        }
        return origMatInit.call(this, info);
    });
}

function dispatchTouchStart (x: number, y: number, id = 1, windowId = 0): void {
    const touch = new Touch(x, y, id);
    const event = new EventTouch([touch], true, Node.EventType.TOUCH_START);
    event.touch = touch;
    event.windowId = windowId;
    pointerEventDispatcher.dispatchEvent(event);
}

test('FIX-01: overlapping flat and tilted panels pick in transparent queue draw order (last drawn wins)', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('fix01-overlap-order');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    const camNode = new Node('OrthoCam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.projection = Camera.ProjectionType.ORTHO;
    cam.orthoHeight = 5;
    cam.near = 0.1;
    cam.far = 100;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    // Panel A (flat): center depth = 5 -> drawn LAST in transparent queue (visually on top).
    const flatNode = new Node('FlatPanel');
    scene.addChild(flatNode);
    flatNode.layer = Layers.Enum.UI_2D;
    flatNode.setPosition(0, 0, -5);
    const flatCanvas = flatNode.addComponent(Canvas)!;
    flatCanvas.alignCanvasWithScreen = false;
    flatNode.getComponent(UITransform)!.setContentSize(6, 4);
    flatCanvas.space = CanvasSpace.WORLD;

    // Panel B (tilted 60 deg around Y): center depth = 6 -> drawn FIRST, but its -X wing swings closer than z = -5.
    const tiltedNode = new Node('TiltedPanel');
    scene.addChild(tiltedNode);
    tiltedNode.layer = Layers.Enum.UI_2D;
    tiltedNode.setPosition(0, 0, -6);
    tiltedNode.setRotationFromEuler(0, 60, 0);
    const tiltedCanvas = tiltedNode.addComponent(Canvas)!;
    tiltedCanvas.alignCanvasWithScreen = false;
    tiltedNode.getComponent(UITransform)!.setContentSize(6, 4);
    tiltedCanvas.space = CanvasSpace.WORLD;

    try {
        const flatSurface = worldSurfaceOf(flatNode)!;
        const tiltedSurface = worldSurfaceOf(tiltedNode)!;
        expect(flatSurface.mesh?.renderer.model).toBeTruthy();
        expect(tiltedSurface.mesh?.renderer.model).toBeTruthy();

        const screenPt3 = cam.camera.worldToScreen(new Vec3(), new Vec3(-1.0, 0, -5));
        const screenPt = new Vec2(screenPt3.x, screenPt3.y);
        const hitFlat = panelHit(flatSurface, screenPt, 0);
        const hitTilted = panelHit(tiltedSurface, screenPt, 0);
        expect(hitFlat.camera).toBe(cam.camera);
        expect(hitTilted.camera).toBe(cam.camera);
        expect(hitTilted.depth).toBeLessThan(hitFlat.depth);
        expect(hitFlat.sortDepth).toBeLessThan(hitTilted.sortDepth);

        const hits: string[] = [];
        flatNode.on(Node.EventType.TOUCH_START, () => hits.push('flat'));
        tiltedNode.on(Node.EventType.TOUCH_START, () => hits.push('tilted'));

        dispatchTouchStart(screenPt.x, screenPt.y, 11);
        expect(hits).toEqual(['flat']);

        // Front-drawn panel without listener at this pixel falls through to the panel behind it.
        hits.length = 0;
        flatNode.off(Node.EventType.TOUCH_START);
        dispatchTouchStart(screenPt.x, screenPt.y, 12);
        expect(hits).toEqual(['tilted']);

        // Higher model.priority draws tilted panel last, so it wins picking.
        hits.length = 0;
        flatNode.on(Node.EventType.TOUCH_START, () => hits.push('flat'));
        tiltedSurface.mesh!.renderer.model!.priority = 10;
        dispatchTouchStart(screenPt.x, screenPt.y, 13);
        expect(hits).toEqual(['tilted']);
    } finally {
        flatNode.destroy();
        tiltedNode.destroy();
        matStub.mockRestore();
    }
});

test('FIX-02: incomplete or throwing stencil provisioning preserves working RenderWindow framebuffer and avoids per-frame retries', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('fix02-fbo-fallback');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);
    const device = root.device;

    const panel = new Node('WorldPanel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(100, 100);
    canvas.space = CanvasSpace.WORLD;

    const colorTex = device.createTexture(new TextureInfo(
        TextureType.TEX2D,
        TextureUsageBit.COLOR_ATTACHMENT | TextureUsageBit.SAMPLED,
        Format.RGBA8,
        64,
        64,
    ));
    const depthOnlyTex = device.createTexture(new TextureInfo(
        TextureType.TEX2D,
        TextureUsageBit.DEPTH_STENCIL_ATTACHMENT,
        Format.DEPTH,
        64,
        64,
    ));
    const colorAtt = new ColorAttachment(Format.RGBA8);
    const depthAtt = new DepthStencilAttachment(Format.DEPTH);
    const origPass = device.createRenderPass(new RenderPassInfo([colorAtt], depthAtt));
    const origFb = device.createFramebuffer(new FramebufferInfo(origPass, [colorTex], depthOnlyTex));

    const win = new RenderWindow();
    Object.assign(win, {
        _device: device,
        _framebuffer: origFb,
        _renderPass: origPass,
        _colorTextures: [colorTex],
        _depthStencilTexture: depthOnlyTex,
        _swapchain: null,
        _width: 64,
        _height: 64,
    });

    const camNode = new Node('OffscreenCam');
    scene.addChild(camNode);
    const camComp = camNode.addComponent(Camera)!;
    camComp.visibility = Layers.Enum.DEFAULT;
    const camera = camComp.camera;
    win.attachCamera(camera);

    const origFbDestroy = jest.spyOn(origFb, 'destroy');
    const origPassDestroy = jest.spyOn(origPass, 'destroy');
    const origDepthDestroy = jest.spyOn(depthOnlyTex, 'destroy');
    const colorDestroy = jest.spyOn(colorTex, 'destroy');

    let badFbDestroy: jest.SpyInstance | undefined;
    let tempPassDestroy: jest.SpyInstance | undefined;
    let tempDepthDestroy: jest.SpyInstance | undefined;

    const origCreateTex = device.createTexture.bind(device);
    const origCreatePass = device.createRenderPass.bind(device);
    const origCreateFb = device.createFramebuffer.bind(device);

    const createTexSpy = jest.spyOn(device, 'createTexture').mockImplementation((info) => {
        const tex = origCreateTex(info);
        tempDepthDestroy = jest.spyOn(tex, 'destroy');
        return tex;
    });
    const createPassSpy = jest.spyOn(device, 'createRenderPass').mockImplementation((info) => {
        const rp = origCreatePass(info);
        tempPassDestroy = jest.spyOn(rp, 'destroy');
        return rp;
    });
    const createFbSpy = jest.spyOn(device, 'createFramebuffer').mockImplementation((info) => {
        const fb = origCreateFb(info);
        Object.defineProperty(fb, 'isComplete', { value: false, configurable: true });
        badFbDestroy = jest.spyOn(fb, 'destroy');
        return fb;
    });

    try {
        const extracted: typeof camera[] = [];
        win.extractRenderCameras(extracted);

        expect(win.framebuffer).toBe(origFb);
        expect(win.framebuffer.renderPass).toBe(origPass);
        expect(win.framebuffer.depthStencilTexture).toBe(depthOnlyTex);
        expect(origFbDestroy).not.toHaveBeenCalled();
        expect(origPassDestroy).not.toHaveBeenCalled();
        expect(origDepthDestroy).not.toHaveBeenCalled();
        expect(colorDestroy).not.toHaveBeenCalled();

        expect(badFbDestroy).toHaveBeenCalledTimes(1);
        expect(tempPassDestroy).toHaveBeenCalledTimes(1);
        expect(tempDepthDestroy).toHaveBeenCalledTimes(1);

        // Same size next frame MUST NOT retry.
        extracted.length = 0;
        win.extractRenderCameras(extracted);
        expect(createTexSpy).toHaveBeenCalledTimes(1);
        expect(createPassSpy).toHaveBeenCalledTimes(1);
        expect(createFbSpy).toHaveBeenCalledTimes(1);

        // Throwing createRenderPass after resize still releases temporary depth and preserves original FBO.
        origFb.colorTextures[0]!.resize(96, 96);
        createPassSpy.mockImplementationOnce(() => { throw new Error('pass failed'); });
        extracted.length = 0;
        win.extractRenderCameras(extracted);
        expect(win.framebuffer).toBe(origFb);
        expect(tempDepthDestroy).toHaveBeenCalledTimes(1);

        // After another resize with valid FBO creation, provisioning succeeds cleanly.
        createFbSpy.mockImplementation((info) => origCreateFb(info));
        origFb.colorTextures[0]!.resize(128, 128);
        extracted.length = 0;
        win.extractRenderCameras(extracted);
        expect(win.framebuffer).not.toBe(origFb);
        expect(win.framebuffer.depthStencilTexture?.format).toBe(Format.DEPTH_STENCIL);
    } finally {
        panel.destroy();
        matStub.mockRestore();
        jest.restoreAllMocks();
        win.framebuffer?.destroy();
        win.framebuffer?.depthStencilTexture?.destroy();
        win.framebuffer?.renderPass?.destroy();
        colorTex.destroy();
    }
});

test('FIX-04 & space lifecycle: runtime switch preserves user transform and keeps Batcher2D._screens unique across re-entrant cancel', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('fix04-runtime-transform-and-screens');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));

    const camNode = new Node('MainCam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const rect = panel.addComponent(UITransform)!;
    rect.setContentSize(300, 200);
    const widget = panel.addComponent(Widget)!;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.setPosition(1.5, 1.2, -8);
    panel.setScale(0.02, 0.02, 0.02);

    const nodeA = new Node('NodeA');
    panel.addChild(nodeA);
    nodeA.layer = Layers.Enum.UI_2D;
    nodeA.addComponent(UITransform)!.setContentSize(300, 200);

    const nodeB = new Node('NodeB');
    panel.addChild(nodeB);
    nodeB.layer = Layers.Enum.UI_2D;
    nodeB.addComponent(UITransform)!.setContentSize(300, 200);

    try {
        // Runtime switch from SCREEN -> WORLD must suspend root Widget WITHOUT overwriting caller transform.
        canvas.space = CanvasSpace.WORLD;
        expect(widget.enabled).toBe(false);
        expect(panel.position.x).toBeCloseTo(1.5, 5);
        expect(panel.position.y).toBeCloseTo(1.2, 5);
        expect(panel.position.z).toBeCloseTo(-8, 5);
        expect(panel.scale.x).toBeCloseTo(0.02, 5);

        const screens = (batcher as unknown as { _screens: Canvas[] })._screens;
        expect(screens.filter((c) => c === canvas)).toHaveLength(1);

        // Nested re-entrant mouse dispatch must not corrupt outer pooled target list (FIX-06),
        // and TOUCH_CANCEL re-entrant space switch keeps _screens deduplicated.
        const screenPt = cam.camera.worldToScreen(new Vec3(), panel.worldPosition);
        expect(screenPt.x).toBeGreaterThan(0);
        expect(screenPt.x).toBeLessThan(800);
        expect(screenPt.y).toBeGreaterThan(0);
        expect(screenPt.y).toBeLessThan(600);

        const order: string[] = [];
        let reentered = false;
        nodeB.on(Node.EventType.MOUSE_MOVE, (e: EventMouse) => {
            e.preventSwallow = true;
            if (!reentered) {
                reentered = true;
                order.push('outer:B');
                const inner = new EventMouse(Node.EventType.MOUSE_MOVE, false);
                inner.setLocation(screenPt.x, screenPt.y);
                pointerEventDispatcher.dispatchEvent(inner);
            } else {
                order.push('inner:B');
            }
        });
        nodeA.on(Node.EventType.MOUSE_MOVE, () => {
            order.push(order.includes('inner:B') && !order.includes('inner:A') ? 'inner:A' : 'outer:A');
        });
        const outer = new EventMouse(Node.EventType.MOUSE_MOVE, false);
        outer.setLocation(screenPt.x, screenPt.y);
        pointerEventDispatcher.dispatchEvent(outer);
        expect(order).toEqual(['outer:B', 'inner:B', 'inner:A', 'outer:A']);

        panel.on(Node.EventType.TOUCH_START, () => {});
        panel.on(Node.EventType.TOUCH_CANCEL, () => {
            canvas.space = CanvasSpace.SCREEN;
        });
        dispatchTouchStart(screenPt.x, screenPt.y, 21);
        canvas.enabled = false;
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screens.filter((c) => c === canvas)).toHaveLength(0);

        canvas.enabled = true;
        expect(screens.filter((c) => c === canvas)).toHaveLength(1);
    } finally {
        panel.destroy();
        matStub.mockRestore();
    }
});

test('P0-#1, P1-#6 & P1-#7 (Direct): stencil clear bypasses depthTest, subpass stencil check uses active index, and fallback depth omits SAMPLED', () => {
    const stencil = new WorldCanvasStencil();
    // Stencil clear stages sit at z_ndc = 0 (depth 0.5 in GL) and must bypass scene depth testing.
    expect(stencil.getStencilStage(Stage.CLEAR).depthTest).toBe(false);
    expect(stencil.getStencilStage(Stage.CLEAR).depthWrite).toBe(false);
    expect(stencil.getStencilStage(Stage.CLEAR_INVERTED).depthTest).toBe(false);
    expect(stencil.getStencilStage(Stage.CLEAR_INVERTED).depthWrite).toBe(false);

    // Non-clear stages (mask stamp & UI content) keep depthTest = true / LESS_EQUAL / depthWrite = false.
    for (const stage of [Stage.ENTER_LEVEL, Stage.ENTER_LEVEL_INVERTED, Stage.ENABLED, Stage.DISABLED]) {
        const dss = stencil.getStencilStage(stage);
        expect(dss.depthTest).toBe(true);
        expect(dss.depthWrite).toBe(false);
        expect(dss.depthFunc).toBe(ComparisonFunc.LESS_EQUAL);
    }

    // Verify nested mask stack CLEAR / CLEAR_INVERTED also keep depthTest === false.
    stencil.pushMask();
    expect(stencil.getStencilStage(Stage.CLEAR).depthTest).toBe(false);
    expect(stencil.getStencilStage(Stage.CLEAR_INVERTED).depthTest).toBe(false);
    expect(stencil.getStencilStage(Stage.ENABLED).depthTest).toBe(true);

    // P1-#6: recordCanvas honors explicit subpass index when checking subPasses[subpass].depthStencil.
    const matStub = stubDirectMaterial();
    const scene = new Scene('p1-6-7-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);
    const device = root.device;

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(100, 100);
    canvas.space = CanvasSpace.WORLD;

    const surface = worldSurfaceOf(panel)!;
    const subModel = surface.mesh!.renderer.model!.subModels[0];
    // Add two dummy batches so batches.length > 1 (non-empty replay check passes).
    surface.content.batches.push({ visFlags: 0, shaders: [], passes: [] } as never, { visFlags: 0, shaders: [], passes: [] } as never);
    const drawSpy = jest.fn();
    const fakeCmd = {
        bindPipelineState: jest.fn(),
        bindDescriptorSet: jest.fn(),
        bindInputAssembler: jest.fn(),
        draw: drawSpy,
    };
    const multiSubPass = {
        depthStencilAttachment: { format: Format.DEPTH_STENCIL },
        subPasses: [
            new SubpassInfo([], [0], [], [], 1), // subpass 0 has depth-stencil attachment 1
            new SubpassInfo([], [0], [], [], -1), // subpass 1 has NO depth-stencil attachment
        ],
    };

    try {
        // Subpass 1 lacks depth-stencil -> consumed without drawing marker.
        expect(recordCanvas(subModel, device, multiSubPass as never, fakeCmd as never, 1)).toBe(true);
        expect(drawSpy).not.toHaveBeenCalled();

        // P1-#7: Web fallback depth-stencil provisioning omits TextureUsageBit.SAMPLED when original FBO has no depth texture.
        const colorTex = device.createTexture(new TextureInfo(
            TextureType.TEX2D,
            TextureUsageBit.COLOR_ATTACHMENT | TextureUsageBit.SAMPLED,
            Format.RGBA8,
            64,
            64,
        ));
        const rp = device.createRenderPass(new RenderPassInfo([new ColorAttachment(Format.RGBA8)]));
        const fb = device.createFramebuffer(new FramebufferInfo(rp, [colorTex]));
        const win = new RenderWindow();
        Object.assign(win, {
            _device: device,
            _framebuffer: fb,
            _renderPass: rp,
            _colorTextures: [colorTex],
            _depthStencilTexture: null,
            _swapchain: null,
            _width: 64,
            _height: 64,
        });
        const camNode = new Node('OffCam');
        scene.addChild(camNode);
        const cam = camNode.addComponent(Camera)!;
        cam.visibility = Layers.Enum.DEFAULT;
        win.attachCamera(cam.camera);

        const createdInfos: TextureInfo[] = [];
        const origCreateTex = device.createTexture.bind(device);
        const texSpy = jest.spyOn(device, 'createTexture').mockImplementation((info: TextureInfo) => {
            createdInfos.push(info);
            return origCreateTex(info);
        });
        try {
            win.extractRenderCameras([]);
            expect(createdInfos).toHaveLength(1);
            expect(createdInfos[0].usage & TextureUsageBit.DEPTH_STENCIL_ATTACHMENT).toBe(TextureUsageBit.DEPTH_STENCIL_ATTACHMENT);
            expect(createdInfos[0].usage & TextureUsageBit.SAMPLED).toBe(0);
        } finally {
            texSpy.mockRestore();
            win.framebuffer?.destroy();
            win.framebuffer?.depthStencilTexture?.destroy();
            win.framebuffer?.renderPass?.destroy();
            colorTex.destroy();
        }
    } finally {
        surface.content.batches.length = 0;
        panel.destroy();
        matStub.mockRestore();
    }
});

test('P0-#3 (Web Direct): Graphics/Mask moved while hidden or culled invalidates Model local data upon return', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('p0-3-direct-graphics-sync');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));

    const panel = new Node('DirectPanel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(200, 200);
    canvas.space = CanvasSpace.WORLD;

    const gfxNode = new Node('Gfx');
    panel.addChild(gfxNode);
    gfxNode.layer = Layers.Enum.UI_2D;
    const gfx = gfxNode.addComponent(Graphics)!;
    gfx.rect(0, 0, 40, 40);
    gfx.fill();

    try {
        // Frame 1: initial draw syncs _flagChangedVersion and clears model._localDataUpdated.
        const commitSpy = jest.spyOn(batcher, 'commitModel').mockImplementation(() => {});
        (gfx as unknown as { _render: (b: Batcher2D) => void })._render(batcher);
        const model = gfx.model!;
        expect(model).toBeTruthy();
        (model as unknown as { _localDataUpdated: boolean })._localDataUpdated = false;
        Node.resetHasChangedFlags();

        // Frame 2: hide panel (simulating skipped walk()), move panel, then end frame via Node.resetHasChangedFlags().
        panel.visible = false;
        panel.setPosition(10, 20, -5);
        gfxNode.updateWorldTransform();
        Node.resetHasChangedFlags();
        expect(gfxNode.hasChangedFlags).toBe(0);
        expect((model as unknown as { _localDataUpdated: boolean })._localDataUpdated).toBe(false);

        // Frame 3: reveal panel and render Graphics: syncWorldGraphics must invalidate local UBO data under Web Direct!
        panel.visible = true;
        (gfx as unknown as { _render: (b: Batcher2D) => void })._render(batcher);
        expect((model as unknown as { _localDataUpdated: boolean })._localDataUpdated).toBe(true);
        commitSpy.mockRestore();
    } finally {
        panel.destroy();
        matStub.mockRestore();
    }
});

test('P2-#10: attachSurface rolls back registry, _sceneGetter and destroys RenderScene when renderer.attach throws', () => {
    const matStub = jest.spyOn(Material.prototype, 'initialize').mockImplementation(() => {
        throw new Error('simulated attach failure');
    });
    const scene = new Scene('p2-10-attach-rollback');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);
    const destroySceneSpy = jest.spyOn(root, 'destroyScene');

    const panel = new Node('BrokenPanel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(100, 100);

    try {
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated attach failure');
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect((canvas as unknown as { _sceneGetter: unknown })._sceneGetter).toBeNull();
        expect(destroySceneSpy).toHaveBeenCalledTimes(1);
    } finally {
        destroySceneSpy.mockRestore();
        matStub.mockRestore();
        panel.destroy();
    }
});

test('PR562-P1 (Direct): cloning a live WORLD Canvas owns one surface when enabled and leaves zero when disabled', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-clone-live-world-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(300, 200);
    canvas.space = CanvasSpace.WORLD;

    const sprNode = new Node('Sprite');
    panel.addChild(sprNode);
    sprNode.layer = Layers.Enum.UI_2D;
    sprNode.addComponent(Sprite);

    const sceneData = new PipelineSceneData();
    const pipelineUBO = new PipelineUBO();
    const clone = instantiate(panel);
    const disabledClone = instantiate(panel);
    try {
        // Active clone attaches its own single surface without keeping the cloned carrier.
        clone.parent = scene;
        CCObject._deferredDestroy();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(clone.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(clone.getComponentsInChildren(MeshRenderer)[0].model).not.toBe(panel.getComponentsInChildren(MeshRenderer)[0].model);

        sceneCulling(sceneData, pipelineUBO, cam.camera);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(clone))).toHaveLength(1);

        // Disabling clone's Canvas removes all clone renderers from hierarchy and sceneCulling.
        clone.getComponent(Canvas)!.enabled = false;
        CCObject._deferredDestroy();
        expect(clone.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        sceneCulling(sceneData, pipelineUBO, cam.camera);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(clone))).toHaveLength(0);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(panel))).toHaveLength(1);

        // Disabling the clone's Canvas BEFORE attaching to scene also discards the inherited carrier.
        disabledClone.getComponent(Canvas)!.enabled = false;
        disabledClone.parent = scene;
        CCObject._deferredDestroy();
        expect(disabledClone.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        sceneCulling(sceneData, pipelineUBO, cam.camera);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(disabledClone))).toHaveLength(0);
    } finally {
        disabledClone.destroy();
        clone.destroy();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P1 (Direct): equal-depth overlapping panels match transparent queue submission order on re-enable and 45-deg Y rotation', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-equal-depth-picking');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    const camNode = new Node('OrthoCam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const cam = camNode.addComponent(Camera)!;
    cam.projection = Camera.ProjectionType.ORTHO;
    cam.orthoHeight = 3;
    cam.near = 0.1;
    cam.far = 100;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const hits: string[] = [];
    function makePanel (name: string, x: number, rotY = 0) {
        const node = new Node(name);
        scene.addChild(node);
        node.layer = Layers.Enum.UI_2D;
        node.setPosition(x, 0, 4);
        if (rotY) node.setRotationFromEuler(0, rotY, 0);
        node.setScale(0.01, 0.01, 0.01);
        const canvas = node.addComponent(Canvas)!;
        canvas.alignCanvasWithScreen = false;
        node.getComponent(UITransform)!.setContentSize(500, 500);
        canvas.space = CanvasSpace.WORLD;

        const btn = new Node(`${name}_Btn`);
        node.addChild(btn);
        btn.layer = Layers.Enum.UI_2D;
        btn.addComponent(UITransform)!.setContentSize(500, 500);
        btn.addComponent(Sprite);
        btn.on(Node.EventType.TOUCH_START, () => hits.push(name));
        return { node, canvas };
    }

    function lastDrawnPanel (panels: { node: Node }[]): string | null {
        const sceneData = new PipelineSceneData();
        const pipelineUBO = new PipelineUBO();
        sceneCulling(sceneData, pipelineUBO, cam.camera);
        // Simulate Forward transparent queue sort (matching RenderQueue.sort with transparentCompareFn).
        const queue = new RenderQueue({ isTransparent: true, phases: 0xffffffff, sortFunc: transparentCompareFn });
        for (const ro of sceneData.renderObjects) {
            const subModels = ro.model.subModels;
            for (let s = 0; s < subModels.length; ++s) {
                const passes = subModels[s].passes;
                for (let p = 0; p < passes.length; ++p) {
                    const pass = passes[p];
                    const hash = (0 << 30) | ((pass.priority as number) << 16) | ((subModels[s].priority as number) << 8) | p;
                    queue.queue.push({
                        priority: ro.model.priority,
                        hash,
                        depth: ro.depth || 0,
                        shaderId: subModels[s].shaders[p].typedID,
                        subModel: subModels[s],
                        passIdx: p,
                    });
                }
            }
        }
        queue.sort();
        const lastSubModel = queue.queue.length ? queue.queue.array[queue.queue.length - 1].subModel : null;
        for (const p of panels) {
            if (worldSurfaceOf(p.node)?.mesh?.renderer.model?.subModels[0] === lastSubModel) return p.node.name;
        }
        return null;
    }

    // Case 1: Coplanar equal-depth panels A & B; disable then re-enable A -> A moves to end of scene.models and draws last.
    const a1 = makePanel('A', 2);
    const b1 = makePanel('B', 0);
    try {
        a1.canvas.enabled = false;
        CCObject._deferredDestroy();
        a1.canvas.enabled = true;
        expect(a1.node.getSiblingIndex()).toBeLessThan(b1.node.getSiblingIndex());
        expect(lastDrawnPanel([a1, b1])).toBe('A');

        hits.length = 0;
        dispatchTouchStart(500, 300, 31);
        expect(hits).toEqual(['A']);
    } finally {
        a1.node.destroy();
        b1.node.destroy();
        CCObject._deferredDestroy();
    }

    // Case 2: Fresh run with both panels rotated 45 deg around Y (equal center depth 6, closer ray hit on A, B drawn last).
    const a2 = makePanel('A', 2, 45);
    const b2 = makePanel('B', 0, 45);
    try {
        expect(lastDrawnPanel([a2, b2])).toBe('B');
        const hitA = panelHit(worldSurfaceOf(a2.node)!, new Vec2(500, 300), 0);
        const hitB = panelHit(worldSurfaceOf(b2.node)!, new Vec2(500, 300), 0);
        expect(hitA.sortDepth).toBeCloseTo(6, 5);
        expect(hitB.sortDepth).toBeCloseTo(6, 5);
        expect(hitA.depth).toBeLessThan(hitB.depth);

        hits.length = 0;
        dispatchTouchStart(500, 300, 32);
        expect(hits).toEqual(['B']);
    } finally {
        a2.node.destroy();
        b2.node.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Direct): failed SurfaceMesh attach rolls back carrier, model, and listeners cleanly', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-attach-rollback');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);
    const renderScene = scene.renderScene!;

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(100, 100);

    const meshDesc = Object.getOwnPropertyDescriptor(MeshRenderer.prototype, 'mesh')!;
    let failOnce = true;
    const meshSpy = jest.spyOn(MeshRenderer.prototype, 'mesh', 'set').mockImplementation(function (this: MeshRenderer, val) {
        meshDesc.set!.call(this, val);
        if (failOnce) {
            failOnce = false;
            throw new Error('simulated mesh setup failure after model attach');
        }
    });

    try {
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated mesh setup failure after model attach');
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.children).toHaveLength(0);
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
        expect(panel.hasEventListener(Node.EventType.SIZE_CHANGED)).toBe(false);
        expect(panel.hasEventListener(Node.EventType.ANCHOR_CHANGED)).toBe(false);
        expect(panel.hasEventListener(Node.EventType.LAYER_CHANGED)).toBe(false);

        // Switching back to SCREEN and retrying WORLD leaves exactly one live carrier and model.
        canvas.space = CanvasSpace.SCREEN;
        canvas.space = CanvasSpace.WORLD;
        CCObject._deferredDestroy();
        expect(worldSurfaceOf(panel)).toBeDefined();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);

        // Disabling the Canvas removes all models from the render scene.
        canvas.enabled = false;
        CCObject._deferredDestroy();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
    } finally {
        meshSpy.mockRestore();
        panel.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Direct): partial SubModel init failure cleans up safely during deferred destruction', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-partial-submodel-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const screens = (batcher as unknown as { _screens: unknown[] })._screens;
    const renderScene = scene.renderScene!;

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(12, 34, 0);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(320, 180);

    // Case 1: createInputAssembler throws inside SubModel.initialize (neither IA nor DS created).
    const origCreateIA = device.createInputAssembler.bind(device);
    let failIA = true;
    const iaSpy = jest.spyOn(device, 'createInputAssembler').mockImplementation((info) => {
        if (failIA) {
            failIA = false;
            throw new Error('simulated createInputAssembler failure');
        }
        return origCreateIA(info);
    });

    // Case 2: createDescriptorSet throws after createInputAssembler succeeds (IA must be destroyed without leaking).
    const origCreateDS = device.createDescriptorSet.bind(device);
    let failDS = false;
    let leakedIADestroySpy: jest.SpyInstance | undefined;
    const dsSpy = jest.spyOn(device, 'createDescriptorSet').mockImplementation((info) => {
        if (failDS) {
            failDS = false;
            throw new Error('simulated createDescriptorSet failure');
        }
        return origCreateDS(info);
    });

    try {
        expect(screens).toContain(canvas);
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated createInputAssembler failure');
        // Failed SCREEN -> WORLD switch restores space, layout, and Batcher2D screen registration.
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screens).toContain(canvas);
        expect(panel.position.x).toBe(12);
        expect(panel.position.y).toBe(34);
        expect(panel.getComponent(UITransform)!.width).toBe(320);
        expect(panel.getComponent(UITransform)!.height).toBe(180);
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.children).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
        expect(() => CCObject._deferredDestroy()).not.toThrow();

        // Direct retry without toggling through SCREEN hits createDescriptorSet failure after IA creation.
        let armFailDS = true;
        iaSpy.mockImplementation((info) => {
            const ia = origCreateIA(info);
            if (armFailDS) {
                armFailDS = false;
                leakedIADestroySpy = jest.spyOn(ia, 'destroy');
                failDS = true;
            }
            return ia;
        });
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated createDescriptorSet failure');
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screens).toContain(canvas);
        expect(leakedIADestroySpy).toHaveBeenCalledTimes(1);
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        expect(panel.getChildByName('World UI surface')).toBeNull();
        expect(renderScene.models).toHaveLength(0);
        expect(() => CCObject._deferredDestroy()).not.toThrow();

        // Direct retry succeeds cleanly without needing an intermediate SCREEN toggle.
        canvas.space = CanvasSpace.WORLD;
        CCObject._deferredDestroy();
        expect(canvas.space).toBe(CanvasSpace.WORLD);
        expect(worldSurfaceOf(panel)).toBeDefined();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);

        // With an owned child Camera and a saved WORLD _alternateLayout (scale 0.01),
        // rolling back a failed SCREEN -> WORLD switch must restore the SCREEN layout BEFORE __preload()
        // so _onResizeCamera() does not leave the child camera at world Z ~= 100500.
        const screenCamNode = new Node('ScreenCam');
        panel.addChild(screenCamNode);
        screenCamNode.setPosition(0, 0, 1000);
        const screenCam = screenCamNode.addComponent(Camera)!;
        panel.setPosition(0, 2, -5);
        panel.setScale(0.01, 0.01, 0.01);
        canvas.space = CanvasSpace.SCREEN;
        canvas.cameraComponent = screenCam;
        canvas.alignCanvasWithScreen = true;
        panel.setPosition(480, 320, 0);
        panel.setScale(1, 1, 1);
        screenCamNode.setPosition(0, 0, 1000);
        const expectedCamWorld = screenCamNode.worldPosition.clone();

        failIA = true;
        iaSpy.mockImplementation((info) => {
            if (failIA) {
                failIA = false;
                throw new Error('simulated camera-rollback createInputAssembler failure');
            }
            return origCreateIA(info);
        });
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated camera-rollback createInputAssembler failure');
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screenCam.enabled).toBe(true);
        expect(panel.scale.x).toBeCloseTo(1, 5);
        expect(panel.scale.z).toBeCloseTo(1, 5);
        expect(panel.worldPosition.x).toBeCloseTo(480, 3);
        expect(panel.worldPosition.y).toBeCloseTo(320, 3);
        expect(screenCamNode.worldPosition.x).toBeCloseTo(expectedCamWorld.x, 3);
        expect(screenCamNode.worldPosition.y).toBeCloseTo(expectedCamWorld.y, 3);
        expect(screenCamNode.worldPosition.z).toBeCloseTo(1000, 3);
        expect(() => CCObject._deferredDestroy()).not.toThrow();
    } finally {
        dsSpy.mockRestore();
        iaSpy.mockRestore();
        panel.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Direct): UISkew coplanar child hits and converts pointer coordinates via full world matrix inversion', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-uiskew-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const cam = camNode.addComponent(Camera)!;
    cam.fov = 45;
    cam.near = 0.1;
    cam.far = 100;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(300, 200);
    canvas.space = CanvasSpace.WORLD;

    const child = new Node('SkewChild');
    panel.addChild(child);
    child.layer = Layers.Enum.UI_2D;
    child.setPosition(0, 0, 0);
    const childTransform = child.addComponent(UITransform)!;
    childTransform.setContentSize(100, 100);
    const skew = child.addComponent(UISkew)!;
    skew.x = 45;

    let hitCount = 0;
    const localPos = new Vec2();
    let localOk = false;
    child.on(Node.EventType.TOUCH_START, (ev: EventTouch) => {
        hitCount++;
        localOk = canvas.getLocalPosition(ev, child, localPos);
    });

    const projectLocal = (node: Node, lx: number, ly: number): Vec2 => {
        const worldPt = Vec3.transformMat4(new Vec3(), new Vec3(lx, ly, 0), node.worldMatrix);
        const screenPt = cam.camera.worldToScreen(new Vec3(), worldPt);
        return new Vec2(screenPt.x, screenPt.y);
    };

    try {
        // Verify UISkew actually sheared child.worldMatrix (panel scale = 0.01 -> m04 = 0.01 * tan(45 deg) = 0.01).
        expect(child.worldMatrix.m04).toBeCloseTo(0.01, 5);
        // Local (40, 40) under UISkew.x = 45 deg projects to Canvas local (80, 40) — outside unskewed [-50, 50].
        const hitScreen = projectLocal(child, 40, 40);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);

        const touch = new Touch(hitScreen.x, hitScreen.y, 71);
        const ev = new EventTouch([touch], true, Node.EventType.TOUCH_START);
        ev.touch = touch;
        ev.windowId = 0;
        pointerEventDispatcher.dispatchEvent(ev);
        expect(hitCount).toBe(1);
        expect(localOk).toBe(true);
        expect(localPos.x).toBeCloseTo(40, 3);
        expect(localPos.y).toBeCloseTo(40, 3);

        const dragLocal = new Vec3();
        expect(worldTouchLocal(child, touch, 'current', dragLocal)).toBe(true);
        expect(dragLocal.x).toBeCloseTo(40, 3);
        expect(dragLocal.y).toBeCloseTo(40, 3);

        // Canvas local (40, -40) maps to child local (80, -40) under skew.x = 45 deg -> outside [-50, 50].
        const missScreen = projectLocal(panel, 40, -40);
        expect(childTransform.hitTest(missScreen, 0)).toBe(false);

        // Singular matrix (skew.x = 45, skew.y = 45 -> det = 0) rejects hitTest and leaves out unchanged.
        skew.y = 45;
        const sentinel2 = new Vec2(123, 456);
        const sentinel3 = new Vec3(7, 8, 9);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(false);
        expect(canvas.getLocalPosition(ev, child, sentinel2)).toBe(false);
        expect(sentinel2.x).toBe(123);
        expect(sentinel2.y).toBe(456);
        expect(worldTouchLocal(child, touch, 'current', sentinel3)).toBe(false);
        expect(sentinel3.x).toBe(7);

        // Coplanar child with only scale.z = 0 keeps receiving hits and exact local coordinates.
        skew.y = 0;
        child.setScale(1, 1, 0);
        const zZeroLocal2 = new Vec2();
        const zZeroLocal3 = new Vec3();
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);
        expect(canvas.getLocalPosition(ev, child, zZeroLocal2)).toBe(true);
        expect(zZeroLocal2.x).toBeCloseTo(40, 3);
        expect(zZeroLocal2.y).toBeCloseTo(40, 3);
        expect(worldTouchLocal(child, touch, 'current', zZeroLocal3)).toBe(true);
        expect(zZeroLocal3.x).toBeCloseTo(40, 3);
        expect(zZeroLocal3.y).toBeCloseTo(40, 3);
        child.setScale(1, 1, 1);

        // Zero X scale still produces a degenerate plane and is rejected cleanly.
        child.setScale(0, 1, 1);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(false);
        expect(canvas.getLocalPosition(ev, child, sentinel2)).toBe(false);
        expect(worldTouchLocal(child, touch, 'current', sentinel3)).toBe(false);
        child.setScale(1, 1, 1);

        // Canvas root with only scale.z = 0 preserves ray intersection, hitTest, and local coordinate conversion.
        const panelTransform = panel.getComponent(UITransform)!;
        const centerScreen = projectLocal(panel, 0, 0);
        panel.setScale(0.01, 0.01, 0);
        const rootZZeroLocal2 = new Vec2();
        const rootZZeroLocal3 = new Vec3();
        expect(panelTransform.hitTest(centerScreen, 0)).toBe(true);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);
        expect(canvas.getLocalPosition(ev, child, rootZZeroLocal2)).toBe(true);
        expect(rootZZeroLocal2.x).toBeCloseTo(40, 3);
        expect(rootZZeroLocal2.y).toBeCloseTo(40, 3);
        expect(worldTouchLocal(child, touch, 'current', rootZZeroLocal3)).toBe(true);
        expect(rootZZeroLocal3.x).toBeCloseTo(40, 3);
        expect(rootZZeroLocal3.y).toBeCloseTo(40, 3);

        // Collapsed Canvas root XY plane is still rejected cleanly.
        panel.setScale(0, 0.01, 0.01);
        expect(panelTransform.hitTest(centerScreen, 0)).toBe(false);
        expect(canvas.getLocalPosition(ev, child, sentinel2)).toBe(false);
        panel.setScale(0.01, 0.01, 0.01);

        // SCREEN Canvas.getLocalPosition keeps full 4x4 inversion matching UITransform.convertToNodeSpaceAR().
        const screenCanvasNode = new Node('ScreenCanvas');
        scene.addChild(screenCanvasNode);
        screenCanvasNode.layer = Layers.Enum.UI_2D;
        screenCanvasNode.setPosition(0, 0, 0);
        const screenCanvas = screenCanvasNode.addComponent(Canvas)!;
        screenCanvas.alignCanvasWithScreen = false;
        screenCanvasNode.getComponent(UITransform)!.setContentSize(400, 300);

        const scaledParent = new Node('ScaledParent');
        screenCanvasNode.addChild(scaledParent);
        scaledParent.setScale(2, 1, 1);

        const rotatedChild = new Node('RotatedChild');
        scaledParent.addChild(rotatedChild);
        rotatedChild.setRotationFromEuler(0, 45, 0);
        const rotatedTransform = rotatedChild.addComponent(UITransform)!;

        const screenTouch = new Touch(40, 20, 73);
        const screenEv = new EventTouch([screenTouch], true, Node.EventType.TOUCH_START);
        screenEv.touch = screenTouch;
        jest.spyOn(screenEv, 'getUILocation').mockImplementation((out?: Vec2) => (out ? out.set(40, 20) : new Vec2(40, 20)));
        const expectedAR = rotatedTransform.convertToNodeSpaceAR(new Vec3(40, 20, 0));
        const screenLocal = new Vec2();
        expect(screenCanvas.getLocalPosition(screenEv, rotatedChild, screenLocal)).toBe(true);
        expect(screenLocal.x).toBeCloseTo(expectedAR.x, 4);
        expect(screenLocal.y).toBeCloseTo(expectedAR.y, 4);
        expect(screenLocal.x).toBeCloseTo(20 * Math.SQRT1_2, 4);
        expect(screenLocal.y).toBeCloseTo(20, 4);

        // Singular SCREEN child returns false and preserves out.
        rotatedChild.setScale(0, 1, 1);
        const screenSentinel = new Vec2(77, 88);
        expect(screenCanvas.getLocalPosition(screenEv, rotatedChild, screenSentinel)).toBe(false);
        expect(screenSentinel.x).toBe(77);
        expect(screenSentinel.y).toBe(88);
        screenCanvasNode.destroy();

        // Mask under WORLD Canvas: scale.z = 0 works normally; degenerate XY planes respect inverted flag.
        const maskNode = new Node('SingularMask');
        panel.addChild(maskNode);
        maskNode.layer = Layers.Enum.UI_2D;
        maskNode.addComponent(UITransform)!.setContentSize(100, 100);
        const mask = maskNode.addComponent(Mask)!;
        const centerWorld = Vec3.transformMat4(new Vec3(), new Vec3(0, 0, 0), panel.worldMatrix);
        const outsideWorld = Vec3.transformMat4(new Vec3(), new Vec3(80, 0, 0), panel.worldMatrix);
        maskNode.setScale(1, 1, 0);
        mask.inverted = false;
        expect(mask.isHit(centerWorld)).toBe(true);
        expect(mask.isHit(outsideWorld)).toBe(false);
        mask.inverted = true;
        expect(mask.isHit(centerWorld)).toBe(false);
        expect(mask.isHit(outsideWorld)).toBe(true);

        maskNode.setScale(0, 1, 1);
        mask.inverted = false;
        expect(mask.isHit(centerWorld)).toBe(false);
        mask.inverted = true;
        expect(mask.isHit(centerWorld)).toBe(true);

        maskNode.setScale(1, 1, 1);
        const maskSkew = maskNode.addComponent(UISkew)!;
        maskSkew.x = 45;
        maskSkew.y = 45;
        mask.inverted = false;
        expect(mask.isHit(centerWorld)).toBe(false);
        mask.inverted = true;
        expect(mask.isHit(centerWorld)).toBe(true);
    } finally {
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Direct): destroying carrier does not rebuild inside NODE_DESTROYED and retries safely on later update', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-carrier-deferred-destroy-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const walkSpy = jest.spyOn(batcher, 'walk').mockImplementation(() => {});
    const renderScene = scene.renderScene!;

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(200, 100);
    canvas.space = CanvasSpace.WORLD;

    const uiChild = new Node('OrdinaryChild');
    panel.addChild(uiChild);
    uiChild.layer = Layers.Enum.UI_2D;
    uiChild.addComponent(UITransform)!.setContentSize(80, 40);

    const surface = worldSurfaceOf(panel)!;
    const firstCarrier = surface.mesh!.node;

    const origCreateIA = device.createInputAssembler.bind(device);
    let failIA = true;
    const iaSpy = jest.spyOn(device, 'createInputAssembler').mockImplementation((info) => {
        if (failIA) {
            failIA = false;
            throw new Error('simulated rebuild createInputAssembler failure');
        }
        return origCreateIA(info);
    });

    try {
        const panelTransform = panel.getComponent(UITransform)!;
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(true);

        // Destroying the carrier and flushing deferred destruction must never throw or rebuild inside NODE_DESTROYED.
        firstCarrier.destroy();
        expect(() => CCObject._deferredDestroy()).not.toThrow();
        expect(firstCarrier.isValid).toBe(false);
        expect(surface.mesh!.node).toBeNull();
        expect(surface.mesh!.renderer).toBeNull();
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);
        expect(failIA).toBe(true); // createInputAssembler was NOT invoked during NODE_DESTROYED.

        // Detached carrier must not throw and must not accept ghost hits while unrendered.
        const detachedHit = panelHit(surface, new Vec2(400, 300), 0);
        expect(detachedHit.depth).toBe(-1);
        expect(detachedHit.camera).toBeNull();
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(false);

        // Next update retries attachment, handles the one-time failure safely, and keeps scene tree intact across flushes.
        expect(() => batcher.update()).not.toThrow();
        expect(failIA).toBe(false);
        expect(surface.mesh!.node).toBeNull();
        expect(surface.mesh!.renderer).toBeNull();
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(false);
        expect(() => CCObject._deferredDestroy()).not.toThrow();
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);

        // Following update recovers the carrier cleanly with one live model and restores picking.
        expect(() => batcher.update()).not.toThrow();
        expect(surface.mesh!.node?.isValid).toBe(true);
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(true);
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);

        // Same-frame dying carrier whose rebuild throws before addComponent clears both node and renderer cleanly.
        const secondCarrier = surface.mesh!.node;
        let failChildAdded = true;
        const onChildAdded = (): void => {
            if (failChildAdded) {
                failChildAdded = false;
                throw new Error('simulated CHILD_ADDED failure before addComponent');
            }
        };
        panel.on(Node.EventType.CHILD_ADDED, onChildAdded);
        try {
            secondCarrier.destroy();
            expect(() => batcher.update()).not.toThrow();
            expect(failChildAdded).toBe(false);
            expect(surface.mesh!.node).toBeNull();
            expect(surface.mesh!.renderer).toBeNull();
            expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(false);
            expect(() => CCObject._deferredDestroy()).not.toThrow();
        } finally {
            panel.off(Node.EventType.CHILD_ADDED, onChildAdded);
        }
        expect(() => batcher.update()).not.toThrow();
        expect(surface.mesh!.node?.isValid).toBe(true);
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(true);
    } finally {
        iaSpy.mockRestore();
        walkSpy.mockRestore();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P1 (Direct): hiding an overlapping WORLD child with Layers.Enum.NONE passes clicks to the node beneath and restores on re-show', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p1-none-layer-direct');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const cam = camNode.addComponent(Camera)!;
    // Only DEFAULT is visible on the 3D camera; UI children keep UI_2D via root layer mapping.
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(200, 100);
    canvas.space = CanvasSpace.WORLD;

    const green = new Node('Green');
    panel.addChild(green);
    green.layer = Layers.Enum.UI_2D;
    green.addComponent(UITransform)!.setContentSize(100, 60);

    const red = new Node('Red');
    panel.addChild(red);
    red.layer = Layers.Enum.UI_2D;
    red.addComponent(UITransform)!.setContentSize(100, 60);

    const hits: string[] = [];
    green.on(Node.EventType.TOUCH_START, () => { hits.push('green'); });
    red.on(Node.EventType.TOUCH_START, () => { hits.push('red'); });

    const tapCenter = (id: number): void => {
        const touch = new Touch(400, 300, id);
        const ev = new EventTouch([touch], true, Node.EventType.TOUCH_START);
        ev.touch = touch;
        ev.windowId = 0;
        pointerEventDispatcher.dispatchEvent(ev);
    };

    try {
        // Initially red sits above green and receives the tap (UI_2D children still work under DEFAULT camera).
        tapCenter(81);
        expect(hits).toEqual(['red']);

        // Setting red's layer to NONE hides it from picking so green receives the tap.
        hits.length = 0;
        red.layer = Layers.Enum.NONE;
        expect(red.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(false);
        expect(green.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(true);
        tapCenter(82);
        expect(hits).toEqual(['green']);

        // Restoring red's layer returns hits to red.
        hits.length = 0;
        red.layer = Layers.Enum.UI_2D;
        expect(red.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(true);
        tapCenter(83);
        expect(hits).toEqual(['red']);
    } finally {
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (SCREEN): Canvas.getLocalPosition uses the active UI camera for unaligned and aligned SCREEN canvases', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-screen-camera-local-pos');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    // 1. Unaligned WORLD Canvas converted to SCREEN creates an owned orthographic camera centered on (0, 0).
    const panel = new Node('UnalignedCanvas');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 0);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(200, 100);
    canvas.space = CanvasSpace.WORLD;
    canvas.space = CanvasSpace.SCREEN;

    const autoCam = canvas.cameraComponent!;
    expect(autoCam).toBeDefined();
    autoCam.camera.resize(960, 600);
    autoCam.camera.update(true);

    const anchorScreen = autoCam.camera.worldToScreen(new Vec3(), panel.worldPosition);
    const offsetWorld = new Vec3(30, -15, 0);
    const offsetScreen = autoCam.camera.worldToScreen(new Vec3(), offsetWorld);

    const makeTouch = (sx: number, sy: number, uiX: number, uiY: number, id: number): EventTouch => {
        const touch = new Touch(sx, sy, id);
        const ev = new EventTouch([touch], true, Node.EventType.TOUCH_START);
        ev.touch = touch;
        ev.windowId = 0;
        jest.spyOn(ev, 'getLocation').mockImplementation((out?: Vec2) => (out ? out.set(sx, sy) : new Vec2(sx, sy)));
        jest.spyOn(ev, 'getUILocation').mockImplementation((out?: Vec2) => (out ? out.set(uiX, uiY) : new Vec2(uiX, uiY)));
        return ev;
    };

    try {
        // Clicking the Canvas anchor must yield (0, 0), not the design-resolution center (480, 300).
        const out = new Vec2(999, 999);
        const centerEv = makeTouch(anchorScreen.x, anchorScreen.y, 480, 300, 91);
        expect(canvas.getLocalPosition(centerEv, panel, out)).toBe(true);
        expect(out.x).toBeCloseTo(0, 3);
        expect(out.y).toBeCloseTo(0, 3);

        const offsetEv = makeTouch(offsetScreen.x, offsetScreen.y, 510, 285, 92);
        expect(canvas.getLocalPosition(offsetEv, panel, out)).toBe(true);
        expect(out.x).toBeCloseTo(30, 3);
        expect(out.y).toBeCloseTo(-15, 3);

        // 2. Default aligned SCREEN Canvas at (480, 300) with UI camera at (480, 300, 1000) maps screen center to (0, 0).
        panel.setPosition(480, 300, 0);
        autoCam.node.setWorldPosition(480, 300, 1000);
        autoCam.orthoHeight = 300;
        autoCam.camera.update(true);
        const alignedCenter = autoCam.camera.worldToScreen(new Vec3(), new Vec3(480, 300, 0));
        const alignedEv = makeTouch(alignedCenter.x, alignedCenter.y, 480, 300, 93);
        expect(canvas.getLocalPosition(alignedEv, panel, out)).toBe(true);
        expect(out.x).toBeCloseTo(0, 3);
        expect(out.y).toBeCloseTo(0, 3);
    } finally {
        panel.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Editor Prefab): switching space on linked prefab child and nested prefab child records layout overrides', () => {
    const matStub = stubDirectMaterial();
    const constants = jest.requireMock('internal:constants');
    const prevEditor = constants.EDITOR;
    const prevEditorNotPreview = constants.EDITOR_NOT_IN_PREVIEW;
    let prefabRoot: Node | undefined;
    let outerRoot: Node | undefined;

    try {
        constants.EDITOR_NOT_IN_PREVIEW = true;
        const scene = new Scene('pr562-p2-prefab-child-override');
        director.runSceneImmediate(scene);
        const root = director.root!;
        if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

        // 1. Linked prefab with a child Canvas.
        prefabRoot = new Node('PrefabRoot');
        scene.addChild(prefabRoot);
        const rootInstance = new PrefabInstance();
        rootInstance.fileId = 'root-inst';
        const rootInfo = new PrefabInfo();
        rootInfo.root = prefabRoot;
        rootInfo.fileId = 'root-node-id';
        rootInfo.instance = rootInstance;
        prefabRoot._prefab = rootInfo;

        const childPanel = new Node('ChildCanvas');
        prefabRoot.addChild(childPanel);
        childPanel.layer = Layers.Enum.UI_2D;
        const childInfo = new PrefabInfo();
        childInfo.root = prefabRoot;
        childInfo.fileId = 'child-canvas-id';
        childPanel._prefab = childInfo;
        const childCanvas = childPanel.addComponent(Canvas)!;
        childCanvas.alignCanvasWithScreen = true;
        const childRect = childPanel.getComponent(UITransform)!;
        childRect.__prefab = new CompPrefabInfo();
        childRect.__prefab.fileId = 'child-ui-id';
        childCanvas.space = CanvasSpace.WORLD;
        // Reset to known WORLD layout and clear prior overrides before testing WORLD -> SCREEN.
        childPanel.setPosition(0, 2, -5);
        childPanel.setScale(0.01, 0.01, 0.01);
        childRect.setContentSize(200, 100);
        rootInstance.propertyOverrides.length = 0;

        // 2. Nested linked prefab (OuterRoot -> InnerRoot -> NestedCanvas).
        outerRoot = new Node('OuterRoot');
        scene.addChild(outerRoot);
        const outerInstance = new PrefabInstance();
        outerInstance.fileId = 'outer-inst';
        const outerInfo = new PrefabInfo();
        outerInfo.root = outerRoot;
        outerInfo.fileId = 'outer-node-id';
        outerInfo.instance = outerInstance;
        outerRoot._prefab = outerInfo;

        const innerRoot = new Node('InnerRoot');
        outerRoot.addChild(innerRoot);
        const innerInstance = new PrefabInstance();
        innerInstance.fileId = 'inner-inst';
        const innerInfo = new PrefabInfo();
        innerInfo.root = innerRoot;
        innerInfo.fileId = 'inner-node-id';
        innerInfo.instance = innerInstance;
        innerRoot._prefab = innerInfo;

        const nestedPanel = new Node('NestedCanvas');
        innerRoot.addChild(nestedPanel);
        nestedPanel.layer = Layers.Enum.UI_2D;
        const nestedInfo = new PrefabInfo();
        nestedInfo.root = innerRoot;
        nestedInfo.fileId = 'nested-canvas-id';
        nestedPanel._prefab = nestedInfo;
        const nestedCanvas = nestedPanel.addComponent(Canvas)!;
        nestedCanvas.alignCanvasWithScreen = true;
        const nestedRect = nestedPanel.getComponent(UITransform)!;
        nestedRect.__prefab = new CompPrefabInfo();
        nestedRect.__prefab.fileId = 'nested-ui-id';
        nestedCanvas.space = CanvasSpace.WORLD;
        nestedPanel.setPosition(0, 2, -5);
        nestedPanel.setScale(0.01, 0.01, 0.01);
        nestedRect.setContentSize(200, 100);
        outerInstance.propertyOverrides.length = 0;
        innerInstance.propertyOverrides.length = 0;

        // Switch linked prefab child WORLD -> SCREEN and verify overrides survive re-expansion.
        childCanvas.space = CanvasSpace.SCREEN;
        const expectedPos = childPanel.position.clone();
        const expectedScale = childPanel.scale.clone();
        const expectedSize = childRect.contentSize.clone();
        constants.EDITOR = true;
        try {
            expect(rootInstance.findPropertyOverride(['child-canvas-id'], ['_lpos'])).toBeTruthy();
            expect(rootInstance.findPropertyOverride(['child-canvas-id'], ['_lscale'])).toBeTruthy();
            expect(rootInstance.findPropertyOverride(['child-ui-id'], ['_contentSize'])).toBeTruthy();
        } finally {
            constants.EDITOR = prevEditor;
        }

        // Simulate prefab re-expansion: reset child to prefab's WORLD transform, then re-apply overrides.
        childPanel.setPosition(0, 2, -5);
        childPanel.setScale(0.01, 0.01, 0.01);
        childRect.setContentSize(200, 100);
        const childTargetMap = {};
        generateTargetMap(prefabRoot, childTargetMap, true);
        applyPropertyOverrides(prefabRoot, rootInstance.propertyOverrides, childTargetMap);
        expect(childPanel.position.x).toBeCloseTo(expectedPos.x, 3);
        expect(childPanel.position.y).toBeCloseTo(expectedPos.y, 3);
        expect(childPanel.scale.x).toBeCloseTo(expectedScale.x, 5);
        expect(childRect.width).toBeCloseTo(expectedSize.width, 3);
        expect(childRect.height).toBeCloseTo(expectedSize.height, 3);

        // Switch nested prefab child WORLD -> SCREEN and verify outer instance records nested localID.
        nestedCanvas.space = CanvasSpace.SCREEN;
        const nestedExpectedPos = nestedPanel.position.clone();
        constants.EDITOR = true;
        try {
            expect(outerInstance.findPropertyOverride(['inner-inst', 'nested-canvas-id'], ['_lpos'])).toBeTruthy();
            expect(outerInstance.findPropertyOverride(['inner-inst', 'nested-ui-id'], ['_contentSize'])).toBeTruthy();
        } finally {
            constants.EDITOR = prevEditor;
        }

        nestedPanel.setPosition(0, 2, -5);
        nestedPanel.setScale(0.01, 0.01, 0.01);
        const nestedTargetMap = {};
        generateTargetMap(outerRoot, nestedTargetMap, true);
        applyPropertyOverrides(outerRoot, outerInstance.propertyOverrides, nestedTargetMap);
        expect(nestedPanel.position.x).toBeCloseTo(nestedExpectedPos.x, 3);
        expect(nestedPanel.position.y).toBeCloseTo(nestedExpectedPos.y, 3);
        expect(nestedPanel.scale.x).toBeCloseTo(1, 5);
    } finally {
        constants.EDITOR = prevEditor;
        constants.EDITOR_NOT_IN_PREVIEW = prevEditorNotPreview;
        prefabRoot?.destroy();
        outerRoot?.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Editor Undo): replaying Canvas component snapshot and onRestore restores node transform and UITransform across Undo/Redo', () => {
    const matStub = stubDirectMaterial();
    const constants = jest.requireMock('internal:constants');
    const prevEditorNotPreview = constants.EDITOR_NOT_IN_PREVIEW;
    let panel: Node | undefined;

    try {
        constants.EDITOR_NOT_IN_PREVIEW = true;
        const scene = new Scene('pr562-p2-editor-undo-restore');
        director.runSceneImmediate(scene);
        const root = director.root!;
        if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

        panel = new Node('UndoCanvas');
        scene.addChild(panel);
        panel.layer = Layers.Enum.UI_2D;
        const canvas = panel.addComponent(Canvas)!;
        canvas.alignCanvasWithScreen = true;
        const rect = panel.getComponent(UITransform)!;
        canvas.space = CanvasSpace.WORLD;
        panel.setPosition(0, 2, -5);
        panel.setScale(0.01, 0.01, 0.01);
        rect.setContentSize(240, 120);

        type SerializedCanvas = {
            _space: CanvasSpace;
            _alternateLayout: unknown;
            _suspendedRoles: number;
            _worldViewer: Camera | null;
            _screenVisibility: number;
            space: CanvasSpace;
        };
        const raw = canvas as unknown as SerializedCanvas;
        const capture = () => ({
            _space: raw._space,
            _alternateLayout: raw._alternateLayout,
            _suspendedRoles: raw._suspendedRoles,
            _worldViewer: raw._worldViewer,
            _screenVisibility: raw._screenVisibility,
        });
        const replay = (snap: ReturnType<typeof capture>) => {
            // Editor snapshot restores serialized _space before the space accessor, then invokes onRestore().
            raw._space = snap._space;
            raw._alternateLayout = snap._alternateLayout;
            raw._suspendedRoles = snap._suspendedRoles;
            raw._worldViewer = snap._worldViewer;
            raw._screenVisibility = snap._screenVisibility;
            raw.space = snap._space;
            canvas.onRestore();
        };

        const worldSnap = capture();
        canvas.space = CanvasSpace.SCREEN;
        const screenPos = panel.position.clone();
        const screenSize = rect.contentSize.clone();
        expect(panel.scale.x).toBeCloseTo(1, 5);
        const screenSnap = capture();

        // Undo WORLD -> SCREEN: restores WORLD mode AND original world transform/size.
        replay(worldSnap);
        expect(canvas.space).toBe(CanvasSpace.WORLD);
        expect(worldSurfaceOf(panel)).toBeDefined();
        expect(panel.position.x).toBeCloseTo(0, 4);
        expect(panel.position.y).toBeCloseTo(2, 4);
        expect(panel.position.z).toBeCloseTo(-5, 4);
        expect(panel.scale.x).toBeCloseTo(0.01, 5);
        expect(rect.width).toBeCloseTo(240, 3);
        expect(rect.height).toBeCloseTo(120, 3);

        // Redo back to SCREEN: restores SCREEN layout.
        replay(screenSnap);
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.position.x).toBeCloseTo(screenPos.x, 3);
        expect(panel.position.y).toBeCloseTo(screenPos.y, 3);
        expect(panel.scale.x).toBeCloseTo(1, 5);
        expect(rect.width).toBeCloseTo(screenSize.width, 3);
    } finally {
        constants.EDITOR_NOT_IN_PREVIEW = prevEditorNotPreview;
        panel?.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});

test('PR562-P2 (Viewport): releasing WORLD touch outside camera viewport cancels instead of clicking while drag stays active, and split SCREEN cameras respect viewport', () => {
    const matStub = stubDirectMaterial();
    const scene = new Scene('pr562-p2-viewport-release-and-split-screen');
    director.runSceneImmediate(scene);
    const root = director.root!;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

    // 1. WORLD camera restricted to left half viewport (x = 0..400 of 800x600).
    const camNode = new Node('WorldLeftCam');
    scene.addChild(camNode);
    camNode.setPosition(0, 0, 10);
    const worldCam = camNode.addComponent(Camera)!;
    worldCam.visibility = Layers.Enum.DEFAULT;
    worldCam.rect = new Rect(0, 0, 0.5, 1);
    worldCam.camera.resize(800, 600);
    worldCam.camera.update(true);

    const panel = new Node('WorldPanel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const worldCanvas = panel.addComponent(Canvas)!;
    worldCanvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(800, 300);
    worldCanvas.space = CanvasSpace.WORLD;

    const btn = new Node('WideBtn');
    panel.addChild(btn);
    btn.layer = Layers.Enum.UI_2D;
    btn.addComponent(UITransform)!.setContentSize(800, 300);

    const events: string[] = [];
    btn.on(Node.EventType.TOUCH_START, () => { events.push('start'); });
    btn.on(Node.EventType.TOUCH_END, () => { events.push('end'); });
    btn.on(Node.EventType.TOUCH_CANCEL, () => { events.push('cancel'); });

    // 2. SCREEN Canvas with split-screen Left (preferred, x=0..400) and Right (x=400..800) ORTHO cameras.
    const screenRoot = new Node('SplitScreenCanvas');
    scene.addChild(screenRoot);
    screenRoot.layer = Layers.Enum.UI_2D;
    screenRoot.setPosition(0, 0, 0);
    const screenCanvas = screenRoot.addComponent(Canvas)!;
    screenCanvas.alignCanvasWithScreen = false;
    screenRoot.getComponent(UITransform)!.setContentSize(1000, 600);

    const leftCamNode = new Node('LeftUICam');
    screenRoot.addChild(leftCamNode);
    leftCamNode.setPosition(0, 0, 100);
    const leftCam = leftCamNode.addComponent(Camera)!;
    leftCam.projection = Camera.ProjectionType.ORTHO;
    leftCam.clearFlags = Camera.ClearFlag.DEPTH_ONLY;
    leftCam.orthoHeight = 300;
    leftCam.visibility = Layers.Enum.UI_2D;
    leftCam.rect = new Rect(0, 0, 0.5, 1);
    leftCam.camera.resize(800, 600);
    leftCam.camera.update(true);
    screenCanvas.cameraComponent = leftCam;

    const rightCamNode = new Node('RightUICam');
    screenRoot.addChild(rightCamNode);
    rightCamNode.setPosition(500, 0, 100);
    const rightCam = rightCamNode.addComponent(Camera)!;
    rightCam.projection = Camera.ProjectionType.ORTHO;
    rightCam.clearFlags = Camera.ClearFlag.DEPTH_ONLY;
    rightCam.orthoHeight = 300;
    rightCam.visibility = Layers.Enum.UI_2D;
    rightCam.rect = new Rect(0.5, 0, 0.5, 1);
    rightCam.camera.resize(800, 600);
    rightCam.camera.update(true);

    const rightCtrl = new Node('RightCtrl');
    screenRoot.addChild(rightCtrl);
    rightCtrl.layer = Layers.Enum.UI_2D;
    rightCtrl.setPosition(500, 0, 0);
    rightCtrl.addComponent(UITransform)!.setContentSize(100, 100);

    const makeTouch = (x: number, y: number, id: number, type: string, touch?: Touch): EventTouch => {
        const t = touch ?? new Touch(x, y, id);
        if (touch) t.setTouchInfo(id, x, y);
        const ev = new EventTouch([t], true, type);
        ev.touch = t;
        ev.windowId = 0;
        return ev;
    };

    try {
        // Press inside viewport (x = 390), drag outside (x = 410), release outside (x = 410) -> cancel, not end.
        const dragTouch = new Touch(390, 300, 95);
        pointerEventDispatcher.dispatchEvent(makeTouch(390, 300, 95, Node.EventType.TOUCH_START, dragTouch));
        expect(events).toEqual(['start']);

        dragTouch.setTouchInfo(95, 410, 300);
        const dragLocal = new Vec3();
        expect(worldTouchLocal(btn, dragTouch, 'current', dragLocal)).toBe(true);
        const outsideLocal = new Vec2();
        expect(worldCanvas.getLocalPosition(makeTouch(410, 300, 95, Node.EventType.TOUCH_MOVE, dragTouch), btn, outsideLocal)).toBe(true);

        pointerEventDispatcher.dispatchEvent(makeTouch(410, 300, 95, Node.EventType.TOUCH_END, dragTouch));
        expect(events).toEqual(['start', 'cancel']);

        // Pressing and releasing inside viewport still emits end.
        events.length = 0;
        const insideTouch = new Touch(390, 300, 96);
        pointerEventDispatcher.dispatchEvent(makeTouch(390, 300, 96, Node.EventType.TOUCH_START, insideTouch));
        pointerEventDispatcher.dispatchEvent(makeTouch(390, 300, 96, Node.EventType.TOUCH_END, insideTouch));
        expect(events).toEqual(['start', 'end']);

        // Split-screen SCREEN Canvas: clicking center of right viewport (x = 600) uses rightCam, not preferred leftCam.
        const rightScreen = rightCam.camera.worldToScreen(new Vec3(), rightCtrl.worldPosition);
        const rightEv = makeTouch(rightScreen.x, rightScreen.y, 97, Node.EventType.TOUCH_START);
        const out = new Vec2(999, 999);
        expect(screenCanvas.getLocalPosition(rightEv, rightCtrl, out)).toBe(true);
        expect(out.x).toBeCloseTo(0, 3);
        expect(out.y).toBeCloseTo(0, 3);
    } finally {
        screenRoot.destroy();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        matStub.mockRestore();
    }
});
