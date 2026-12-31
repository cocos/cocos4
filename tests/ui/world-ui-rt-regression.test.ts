import '../../cocos/2d/world-ui/texture-surface';
import { Camera, CCObject, director, Director, instantiate, Layers, Material, Mat4, Node, Scene, Vec2, Vec3 } from '../../exports/base';
import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import { Canvas, Sprite, UITransform } from '../../cocos/2d';
import { UISkew } from '../../cocos/2d/framework/ui-skew';
import { BlendFactor, DescriptorSetLayoutInfo } from '../../cocos/gfx';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { pointerEventDispatcher } from '../../cocos/2d/event/pointer-event-dispatcher';
import { EventTouch } from '../../cocos/input/types/event/event-touch';
import { Touch } from '../../cocos/input/types/touch';
import { CanvasSpace, type CanvasRoot } from '../../cocos/2d/world-ui/canvas-root';
import { prepareNativeWorldSurfaces, worldSurfaceOf } from '../../cocos/2d/world-ui/surface';
import { OffscreenTarget, UIOffscreenRenderer } from '../../cocos/2d/world-ui/ui-offscreen-renderer';
import type { Pass } from '../../cocos/render-scene/core/pass';
import type { PipelineState } from '../../cocos/gfx';
import { PipelineStateManager } from '../../cocos/rendering/pipeline-state-manager';
import { UBOCamera, UBOGlobal } from '../../cocos/rendering/define';
import { sceneCulling } from '../../cocos/rendering/scene-culling';
import { PipelineSceneData } from '../../cocos/rendering/pipeline-scene-data';
import { PipelineUBO } from '../../cocos/rendering/pipeline-ubo';

function stubRtSurfaceEffect () {
    const original = Material.prototype.initialize;
    return jest.spyOn(Material.prototype, 'initialize').mockImplementation(function (this: Material, info) {
        if (info?.effectName === 'for2d/builtin-world-ui-surface') {
            return original.call(this, { ...info, effectName: 'builtin-unlit', defines: { USE_TEXTURE: true } });
        }
        return original.call(this, info);
    });
}

test('FIX-03 (Web RT): resizing a clean skipped panel during BEFORE_COMMIT preserves cached texture until next collected redraw', () => {
    const stub = stubRtSurfaceEffect();
    const finishSpy = jest.spyOn(OffscreenTarget.prototype, 'finishRedraw');
    const scene = new Scene('fix03-web-rt-resize');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const walkSpy = jest.spyOn(batcher, 'walk').mockImplementation(() => {});

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, -8);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    const rect = panel.getComponent(UITransform)!;
    rect.setContentSize(100, 100);

    let target!: OffscreenTarget;
    const origApply = OffscreenTarget.prototype.applyPendingResize;
    const applySpy = jest.spyOn(OffscreenTarget.prototype, 'applyPendingResize').mockImplementation(function (this: OffscreenTarget) {
        target = this;
        return origApply.call(this);
    });

    try {
        canvas.space = CanvasSpace.WORLD;
        const surface = worldSurfaceOf(panel)!;

        // Frame 1: initial collect + offscreen draw applies 100x100 resize right before drawing.
        batcher.update();
        expect(surface.skippedCollect).toBe(false);
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(applySpy).toHaveBeenCalledTimes(1);
        expect(target.color.width).toBe(100);
        expect(target.color.height).toBe(100);

        const prevColor = target.color;
        const colorDestroySpy = jest.spyOn(prevColor, 'destroy');

        // Frame 2: clean panel skips collection; then BEFORE_COMMIT resizes Canvas 100x100 -> 120x100.
        batcher.update();
        expect(surface.skippedCollect).toBe(true);
        rect.setContentSize(120, 100);

        expect(colorDestroySpy).not.toHaveBeenCalled();
        expect(target.color).toBe(prevColor);
        expect(target.color.width).toBe(100);

        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(colorDestroySpy).not.toHaveBeenCalled();
        expect(target.color).toBe(prevColor);
        expect(target.color.width).toBe(100);

        // Frame 3: dirty panel collects fresh 120x100 batches, atomically swaps storage, and redraws once.
        batcher.update();
        expect(surface.skippedCollect).toBe(false);
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
        expect(colorDestroySpy).toHaveBeenCalledTimes(1);
        expect(target.color).not.toBe(prevColor);
        expect(target.color.width).toBe(120);
        expect(target.color.height).toBe(100);

        // Frame 4: clean again — no redundant redraw.
        batcher.update();
        expect(surface.skippedCollect).toBe(true);
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
    } finally {
        panel.destroy();
        caps.maxTextureSize = prevMaxTex;
        walkSpy.mockRestore();
        applySpy.mockRestore();
        finishSpy.mockRestore();
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('FIX-03 (Native RT): BEFORE_COMMIT resize keeps cached texture until next native collection', () => {
    const stub = stubRtSurfaceEffect();
    const instAttrSpy = jest.spyOn(MeshRenderer.prototype, 'setInstancedAttribute').mockImplementation(() => {});
    const finishSpy = jest.spyOn(OffscreenTarget.prototype, 'finishRedraw');
    const scene = new Scene('fix03-native-rt-resize');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const caps = device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    const layout = device.createDescriptorSetLayout({ bindings: [] } as never);
    const nativeObj = {
        setRootRenderScene: jest.fn(),
        getWorldUISetLayout: jest.fn(() => layout),
        bindWorldUIBuffers: jest.fn(),
        drawWorldUIBatches: jest.fn(),
    };
    jest.spyOn(root, 'batcher2D', 'get').mockReturnValue({
        nativeObj,
        addScreen: jest.fn(),
        removeScreen: jest.fn(),
        update: jest.fn(),
    } as unknown as Batcher2D);

    const constants = jest.requireMock('internal:constants');
    const prevJSB = constants.JSB;
    constants.JSB = true;

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, -8);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    const rect = panel.getComponent(UITransform)!;
    rect.setContentSize(100, 100);

    let target!: OffscreenTarget;
    const origApply = OffscreenTarget.prototype.applyPendingResize;
    const applySpy = jest.spyOn(OffscreenTarget.prototype, 'applyPendingResize').mockImplementation(function (this: OffscreenTarget) {
        target = this;
        return origApply.call(this);
    });

    try {
        canvas.space = CanvasSpace.WORLD;

        prepareNativeWorldSurfaces();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(target.color.width).toBe(100);

        const prevColor = target.color;
        const colorDestroySpy = jest.spyOn(prevColor, 'destroy');

        prepareNativeWorldSurfaces();
        rect.setContentSize(120, 100);
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(colorDestroySpy).not.toHaveBeenCalled();
        expect(target.color).toBe(prevColor);
        expect(target.color.width).toBe(100);

        prepareNativeWorldSurfaces();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
        expect(colorDestroySpy).toHaveBeenCalledTimes(1);
        expect(target.color).not.toBe(prevColor);
        expect(target.color.width).toBe(120);

        prepareNativeWorldSurfaces();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
    } finally {
        constants.JSB = prevJSB;
        panel.destroy();
        caps.maxTextureSize = prevMaxTex;
        layout.destroy();
        applySpy.mockRestore();
        finishSpy.mockRestore();
        instAttrSpy.mockRestore();
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('FIX-05: Web RT offscreen renderer skips non-default passID passes consistently with Direct', () => {
    const scene = new Scene('fix05-rt-passid');
    director.runSceneImmediate(scene);
    const device = director.root!.device;
    const layout = device.createDescriptorSetLayout(new DescriptorSetLayoutInfo([UBOGlobal.DESCRIPTOR, UBOCamera.DESCRIPTOR]));
    const reference = {
        phase: 1,
        phaseID: 10,
        passID: 0xFFFFFFFF,
        pipelineLayout: { setLayouts: [layout] },
        getShaderVariant: () => ({ blocks: [UBOGlobal.LAYOUT, UBOCamera.LAYOUT] }),
    } as unknown as Pass;
    const createCommand = jest.spyOn(device, 'createCommandBuffer');
    const renderer = new UIOffscreenRenderer(device);
    const cmd = createCommand.mock.results[0].value;
    const drawSpy = jest.spyOn(cmd, 'draw');
    const bindPsoSpy = jest.spyOn(cmd, 'bindPipelineState');
    const psoSpy = jest.spyOn(PipelineStateManager, 'getOrCreatePipelineState')
        .mockImplementation((_d, pass) => pass as unknown as PipelineState);

    const node = new Node('Panel');
    scene.addChild(node);
    node.addComponent(UITransform).setContentSize(64, 32);

    const defaultPass = { phase: 1, phaseID: 10, passID: 0xFFFFFFFF, descriptorSet: {} };
    const gbufferPass = { phase: 1, phaseID: 10, passID: 0, descriptorSet: {} };
    const ia = { name: 'ui-ia' };
    const content = {
        batches: [{
            visFlags: 1,
            inputAssembler: ia,
            descriptorSet: {},
            passes: [defaultPass, gbufferPass],
            shaders: [{}, {}],
        }],
    } as unknown as typeof scene.renderScene;

    const surface = { root: { node } as CanvasRoot, content: content! };
    const target = new OffscreenTarget(device, renderer.pass, surface, reference, () => target.projection.update(surface));
    target.resize(64, 32);
    target.syncGeometry();
    target.enabled = true;
    renderer.targets.add(target);

    try {
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(drawSpy).toHaveBeenCalledTimes(1);
        expect(bindPsoSpy).toHaveBeenCalledWith(defaultPass);
        expect(bindPsoSpy).not.toHaveBeenCalledWith(gbufferPass);
    } finally {
        renderer.targets.clear();
        target.destroy();
        renderer.destroy();
        layout.destroy();
        psoSpy.mockRestore();
        jest.restoreAllMocks();
    }
});

test('FIX-08: JSB invalidateRT filters HUD nodes via RT_CONTENT bit while still invalidating RT root and children', () => {
    const root = new Node('RTRoot');
    const child = new Node('RTChild');
    const hud = new Node('HUDNode');
    root.addChild(child);

    jest.resetModules();
    jest.isolateModules(() => {
        jest.doMock('internal:constants', () => ({ JSB: true }), { virtual: true });
        const hooks = jest.requireActual('../../cocos/2d/world-ui/rt-node-hook') as typeof import('../../cocos/2d/world-ui/rt-node-hook');
        const rt = jest.requireActual('../../cocos/2d/world-ui/rt-dirty') as typeof import('../../cocos/2d/world-ui/rt-dirty');
        const markDirty = jest.fn();
        const target = { surface: { root: { node: root } }, markDirty } as unknown as OffscreenTarget;
        const observer = new rt.RTContentObserver(target);
        const weakGetSpy = jest.spyOn(WeakMap.prototype, 'get');
        try {
            expect(hooks.isRTContent(root)).toBe(true);
            expect(hooks.isRTContent(child)).toBe(true);
            expect(hooks.isRTContent(hud)).toBe(false);

            // Ordinary HUD node is rejected by RT_CONTENT bit before touching owners WeakMap.
            weakGetSpy.mockClear();
            rt.invalidateRT(hud);
            expect(weakGetSpy).not.toHaveBeenCalled();
            expect(markDirty).not.toHaveBeenCalled();

            // RT root (e.g. Canvas carrying a Sprite) and descendants invalidate normally.
            rt.invalidateRT(root);
            rt.invalidateRT(child);
            expect(markDirty).toHaveBeenCalledTimes(2);

            // Visibility callback on RT root remains a safe no-op; child visibility invalidates.
            hooks.rtNodeHook?.visibility?.(root);
            expect(markDirty).toHaveBeenCalledTimes(2);
            hooks.rtNodeHook?.visibility?.(child);
            expect(markDirty).toHaveBeenCalledTimes(3);
        } finally {
            weakGetSpy.mockRestore();
            observer.destroy();
        }
        expect(hooks.isRTContent(root)).toBe(false);
        expect(hooks.isRTContent(child)).toBe(false);
    });
    root.destroy();
    hud.destroy();
});

test('P0-#2 & P1-#9 (RT): BEFORE_COMMIT transforms keep frozen collection projection and layer/blend updates mark RT dirty', () => {
    const stub = stubRtSurfaceEffect();
    const finishSpy = jest.spyOn(OffscreenTarget.prototype, 'finishRedraw');
    const scene = new Scene('p0-2-and-p1-9-rt');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const walkSpy = jest.spyOn(batcher, 'walk').mockImplementation(() => {});

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const carrier = new Node('Carrier');
    scene.addChild(carrier);
    const panel = new Node('Panel');
    carrier.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, -8);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(100, 100);

    const child = new Node('ChildSprite');
    panel.addChild(child);
    child.layer = Layers.Enum.UI_2D;
    child.addComponent(UITransform)!.setContentSize(50, 50);
    const sprite = child.addComponent(Sprite)!;

    let target!: OffscreenTarget;
    let renderedView: Mat4 | null = null;
    const origApply = OffscreenTarget.prototype.applyPendingResize;
    const applySpy = jest.spyOn(OffscreenTarget.prototype, 'applyPendingResize').mockImplementation(function (this: OffscreenTarget) {
        target = this;
        renderedView = this.projection.matView.clone();
        return origApply.call(this);
    });

    try {
        canvas.space = CanvasSpace.WORLD;

        // Collect at M1 (0, 0, -8), then move BOTH panel and ancestor (staying inside camera frustum) during BEFORE_COMMIT.
        batcher.update();
        const collectedMatView = target?.projection.matView.clone() ?? null;
        panel.setPosition(1.0, 0.6, -8);
        panel.setRotationFromEuler(0, 25, 0);
        carrier.setPosition(0.5, 0, 0);
        panel.updateWorldTransform();

        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(renderedView).not.toBeNull();

        // The rendered matView MUST match M1 (origin centered around (0,0,-8)), NOT the post-collect M2 (1.5, 0.6, -8).
        const m2Inverse = Mat4.invert(new Mat4(), panel.worldMatrix);
        expect(renderedView!.m12).toBeCloseTo(0, 3);
        expect(renderedView!.m12).not.toBeCloseTo(m2Inverse.m12, 1);
        if (collectedMatView) {
            expect(renderedView!.equals(collectedMatView)).toBe(true);
        }

        // Next dirty frame collects at M2 and updates projection to match M2.
        // P1-#9a: changing child Node.layer marks RT dirty and triggers redraw with M2.
        child.layer = 0;
        batcher.update();
        const expectedM2View = target.projection.matView.clone();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
        expect(renderedView!.equals(expectedM2View)).toBe(true);
        expect(renderedView!.m12).not.toBeCloseTo(0, 1);

        // Restoring child layer also marks RT dirty.
        child.layer = Layers.Enum.UI_2D;
        batcher.update();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(3);

        // P1-#9b: in-place blend state mutation via _updateBlendFunc() marks RT dirty without replacing material.
        const blendMat = new Material();
        blendMat.initialize({ effectName: 'builtin-unlit' });
        sprite.setSharedMaterial(blendMat, 0);
        batcher.update();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(4);

        (sprite as unknown as { _dstBlendFactor: BlendFactor })._dstBlendFactor = BlendFactor.ONE;
        sprite._updateBlendFunc();
        batcher.update();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(5);
        blendMat.destroy();
    } finally {
        carrier.destroy();
        caps.maxTextureSize = prevMaxTex;
        walkSpy.mockRestore();
        applySpy.mockRestore();
        finishSpy.mockRestore();
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P1 (RT): cloning a live WORLD Canvas discards inherited carrier and equal-depth panels match submission order', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-rt-clone-and-equal-depth');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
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
    const panel = new Node('A');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(2, 0, 4);
    panel.setScale(0.01, 0.01, 0.01);
    const canvasA = panel.addComponent(Canvas)!;
    canvasA.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(500, 500);
    canvasA.space = CanvasSpace.WORLD;
    const btnA = new Node('BtnA');
    panel.addChild(btnA);
    btnA.layer = Layers.Enum.UI_2D;
    btnA.addComponent(UITransform)!.setContentSize(500, 500);
    btnA.addComponent(Sprite);
    btnA.on(Node.EventType.TOUCH_START, () => hits.push('A'));

    const clone = instantiate(panel);
    clone.name = 'B';
    clone.setPosition(0, 0, 4);
    const sceneData = new PipelineSceneData();
    const pipelineUBO = new PipelineUBO();
    try {
        clone.parent = scene;
        CCObject._deferredDestroy();
        const panelRenderers = panel.getComponentsInChildren(MeshRenderer);
        const cloneRenderers = clone.getComponentsInChildren(MeshRenderer);
        expect(panelRenderers).toHaveLength(1);
        expect(cloneRenderers).toHaveLength(1);
        expect(cloneRenderers[0].sharedMaterial).not.toBe(panelRenderers[0].sharedMaterial);

        // Attach listener to clone's button for equal-depth RT picking test.
        const btnB = clone.getChildByName('BtnA')!;
        btnB.on(Node.EventType.TOUCH_START, () => hits.push('B'));

        // Re-enable A so A moves after B in scene.models -> A draws last and receives the click.
        canvasA.enabled = false;
        CCObject._deferredDestroy();
        canvasA.enabled = true;
        const touch = new Touch(500, 300, 41);
        const ev = new EventTouch([touch], true, Node.EventType.TOUCH_START);
        ev.touch = touch;
        ev.windowId = 0;
        hits.length = 0;
        pointerEventDispatcher.dispatchEvent(ev);
        expect(hits).toEqual(['A']);

        // Disabling clone's Canvas leaves zero renderers on clone and zero culled clone models.
        clone.getComponent(Canvas)!.enabled = false;
        CCObject._deferredDestroy();
        expect(clone.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        sceneCulling(sceneData, pipelineUBO, cam.camera);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(clone))).toHaveLength(0);
        expect(sceneData.renderObjects.filter((ro) => ro.model.node?.isChildOf(panel))).toHaveLength(1);
    } finally {
        clone.destroy();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P2 (RT): incomplete replacement framebuffer preserves cached image, rebinds on recovery, and retries dirty redraw', () => {
    const stub = stubRtSurfaceEffect();
    const finishSpy = jest.spyOn(OffscreenTarget.prototype, 'finishRedraw');
    const scene = new Scene('pr562-p2-rt-resize-rollback');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const caps = device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const walkSpy = jest.spyOn(batcher, 'walk').mockImplementation(() => {});

    const camNode = new Node('Cam');
    scene.addChild(camNode);
    const cam = camNode.addComponent(Camera)!;
    cam.visibility = Layers.Enum.DEFAULT;
    cam.camera.resize(800, 600);
    cam.camera.update(true);

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(0, 0, -8);
    panel.setScale(0.01, 0.01, 0.01);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    const rect = panel.getComponent(UITransform)!;
    rect.setContentSize(100, 100);

    let target!: OffscreenTarget;
    const origApply = OffscreenTarget.prototype.applyPendingResize;
    const applySpy = jest.spyOn(OffscreenTarget.prototype, 'applyPendingResize').mockImplementation(function (this: OffscreenTarget) {
        target = this;
        return origApply.call(this);
    });

    let failFramebuffer = false;
    const origCreateFb = device.createFramebuffer.bind(device);
    const createFbSpy = jest.spyOn(device, 'createFramebuffer').mockImplementation((info) => {
        const fb = origCreateFb(info);
        if (failFramebuffer) {
            Object.defineProperty(fb, 'isComplete', { configurable: true, get: () => false });
        }
        return fb;
    });

    try {
        canvas.space = CanvasSpace.WORLD;
        const surface = worldSurfaceOf(panel)!;

        // Frame 1: render 100x100 cleanly.
        batcher.update();
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(target.area.width).toBe(100);
        expect(target.area.height).toBe(100);
        const cachedColor = target.color;
        const cachedFb = target.framebuffer;
        const cachedColorDestroySpy = jest.spyOn(cachedColor, 'destroy');
        const cachedFbDestroySpy = jest.spyOn(cachedFb, 'destroy');
        const passBindSpy = jest.spyOn(target.reference, 'bindTexture');

        // Frame 2: resize to 120x100 with incomplete replacement framebuffer.
        failFramebuffer = true;
        rect.setContentSize(120, 100);
        batcher.update();
        expect(surface.skippedCollect).toBe(false);
        director.emit(Director.EVENT_BEFORE_RENDER);

        // Previous cached texture & framebuffer remain intact, pass was not rebound, and dirty state persists.
        expect(target.color).toBe(cachedColor);
        expect(target.framebuffer).toBe(cachedFb);
        expect(target.area.width).toBe(100);
        expect(target.area.height).toBe(100);
        expect(cachedColorDestroySpy).not.toHaveBeenCalled();
        expect(cachedFbDestroySpy).not.toHaveBeenCalled();
        expect(passBindSpy).not.toHaveBeenCalled();
        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(target.needsRedraw()).toBe(true);

        // Frame 3: remove failure — next frame retries resize, swaps & rebinds texture, destroys old cache, and marks clean.
        failFramebuffer = false;
        batcher.update();
        expect(surface.skippedCollect).toBe(false);
        director.emit(Director.EVENT_BEFORE_RENDER);

        expect(target.color).not.toBe(cachedColor);
        expect(target.framebuffer).not.toBe(cachedFb);
        expect(target.area.width).toBe(120);
        expect(target.area.height).toBe(100);
        expect(target.color.width).toBe(120);
        expect(target.color.height).toBe(100);
        expect(cachedColorDestroySpy).toHaveBeenCalledTimes(1);
        expect(cachedFbDestroySpy).toHaveBeenCalledTimes(1);
        expect(passBindSpy).toHaveBeenCalledWith(expect.any(Number), target.color);
        expect(finishSpy).toHaveBeenCalledTimes(2);
        expect(target.needsRedraw()).toBe(false);

        // Frame 4: clean — no redundant redraw.
        batcher.update();
        expect(surface.skippedCollect).toBe(true);
        director.emit(Director.EVENT_BEFORE_RENDER);
        expect(finishSpy).toHaveBeenCalledTimes(2);
    } finally {
        createFbSpy.mockRestore();
        applySpy.mockRestore();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        walkSpy.mockRestore();
        finishSpy.mockRestore();
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P2 (RT): failed TextureSurface attach rolls back carrier, model, and listeners cleanly', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-p2-rt-attach-rollback');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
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
            throw new Error('simulated RT mesh setup failure');
        }
    });

    try {
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated RT mesh setup failure');
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.children).toHaveLength(0);
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
        expect(panel.hasEventListener(Node.EventType.SIZE_CHANGED)).toBe(false);

        canvas.space = CanvasSpace.SCREEN;
        canvas.space = CanvasSpace.WORLD;
        CCObject._deferredDestroy();
        expect(worldSurfaceOf(panel)).toBeDefined();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);

        canvas.enabled = false;
        CCObject._deferredDestroy();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
    } finally {
        meshSpy.mockRestore();
        panel.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P2 (RT): partial SubModel init failure cleans up safely during deferred destruction', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-p2-partial-submodel-rt');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const caps = device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    const batcher = root.batcher2D ?? ((root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root));
    const screens = (batcher as unknown as { _screens: unknown[] })._screens;
    const renderScene = scene.renderScene!;

    const panel = new Node('Panel');
    scene.addChild(panel);
    panel.layer = Layers.Enum.UI_2D;
    panel.setPosition(15, 25, 0);
    const canvas = panel.addComponent(Canvas)!;
    canvas.alignCanvasWithScreen = false;
    panel.getComponent(UITransform)!.setContentSize(240, 160);

    const origCreateIA = device.createInputAssembler.bind(device);
    let failIA = true;
    const iaSpy = jest.spyOn(device, 'createInputAssembler').mockImplementation((info) => {
        if (failIA) {
            failIA = false;
            throw new Error('simulated RT createInputAssembler failure');
        }
        return origCreateIA(info);
    });

    try {
        expect(screens).toContain(canvas);
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated RT createInputAssembler failure');
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screens).toContain(canvas);
        expect(panel.position.x).toBe(15);
        expect(panel.position.y).toBe(25);
        expect(worldSurfaceOf(panel)).toBeUndefined();
        expect(panel.children).toHaveLength(0);
        expect(renderScene.models).toHaveLength(0);
        expect(() => CCObject._deferredDestroy()).not.toThrow();

        // Direct retry succeeds cleanly without toggling through SCREEN.
        canvas.space = CanvasSpace.WORLD;
        CCObject._deferredDestroy();
        expect(canvas.space).toBe(CanvasSpace.WORLD);
        expect(worldSurfaceOf(panel)).toBeDefined();
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);

        // Rolling back SCREEN -> WORLD with an owned child Camera restores layout before __preload() in RT too.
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

        failIA = true;
        expect(() => { canvas.space = CanvasSpace.WORLD; }).toThrow('simulated RT createInputAssembler failure');
        expect(canvas.space).toBe(CanvasSpace.SCREEN);
        expect(screenCam.enabled).toBe(true);
        expect(panel.scale.x).toBeCloseTo(1, 5);
        expect(screenCamNode.worldPosition.x).toBeCloseTo(480, 3);
        expect(screenCamNode.worldPosition.y).toBeCloseTo(320, 3);
        expect(screenCamNode.worldPosition.z).toBeCloseTo(1000, 3);
        expect(() => CCObject._deferredDestroy()).not.toThrow();
    } finally {
        iaSpy.mockRestore();
        panel.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P2 (RT): UISkew coplanar child hits and converts pointer coordinates consistently with Direct', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-p2-uiskew-rt');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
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
        expect(child.worldMatrix.m04).toBeCloseTo(0.01, 5);
        const hitScreen = projectLocal(child, 40, 40);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);

        const touch = new Touch(hitScreen.x, hitScreen.y, 72);
        const ev = new EventTouch([touch], true, Node.EventType.TOUCH_START);
        ev.touch = touch;
        ev.windowId = 0;
        pointerEventDispatcher.dispatchEvent(ev);
        expect(hitCount).toBe(1);
        expect(localOk).toBe(true);
        expect(localPos.x).toBeCloseTo(40, 3);
        expect(localPos.y).toBeCloseTo(40, 3);

        const missScreen = projectLocal(panel, 40, -40);
        expect(childTransform.hitTest(missScreen, 0)).toBe(false);

        // Coplanar child with only scale.z = 0 keeps working consistently with Direct.
        child.setScale(1, 1, 0);
        const zZeroPos = new Vec2();
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);
        expect(canvas.getLocalPosition(ev, child, zZeroPos)).toBe(true);
        expect(zZeroPos.x).toBeCloseTo(40, 3);
        expect(zZeroPos.y).toBeCloseTo(40, 3);

        child.setScale(0, 1, 1);
        const sentinel = new Vec2(99, 88);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(false);
        expect(canvas.getLocalPosition(ev, child, sentinel)).toBe(false);
        expect(sentinel.x).toBe(99);
        expect(sentinel.y).toBe(88);
        child.setScale(1, 1, 1);

        // Canvas root with only scale.z = 0 keeps RT enabled, redrawing, and projecting identically to scale.z = 0.01.
        let activeTarget: OffscreenTarget | undefined;
        const origBeginCollect = OffscreenTarget.prototype.beginCollect;
        const beginCollectSpy = jest.spyOn(OffscreenTarget.prototype, 'beginCollect').mockImplementation(function (this: OffscreenTarget) {
            activeTarget = this;
            return origBeginCollect.call(this);
        });
        const surface = worldSurfaceOf(panel)!;
        const panelTransform = panel.getComponent(UITransform)!;
        const centerScreen = projectLocal(panel, 0, 0);
        const sampleWorld3D = Vec3.transformMat4(new Vec3(), new Vec3(80, 40, 0), panel.worldMatrix);
        surface.prepareCollect?.(false);
        expect(activeTarget).toBeDefined();
        const ndcWithZ = Vec3.transformMat4(new Vec3(), sampleWorld3D, activeTarget!.projection.matViewProj);

        panel.setScale(0.01, 0.01, 0);
        const sampleWorldFlat = Vec3.transformMat4(new Vec3(), new Vec3(80, 40, 0), panel.worldMatrix);
        expect(sampleWorldFlat.x).toBeCloseTo(sampleWorld3D.x, 5);
        expect(sampleWorldFlat.y).toBeCloseTo(sampleWorld3D.y, 5);
        expect(sampleWorldFlat.z).toBeCloseTo(sampleWorld3D.z, 5);
        canvas.markWorldDirty();
        surface.prepareCollect?.(false);
        expect(surface.mesh!.renderer.enabled).toBe(true);
        expect(activeTarget!.enabled).toBe(true);
        expect(surface.shouldRedraw?.()).toBe(true);
        const ndcFlatZ = Vec3.transformMat4(new Vec3(), sampleWorldFlat, activeTarget!.projection.matViewProj);
        expect(ndcFlatZ.x).toBeCloseTo(ndcWithZ.x, 5);
        expect(ndcFlatZ.y).toBeCloseTo(ndcWithZ.y, 5);
        expect(panelTransform.hitTest(centerScreen, 0)).toBe(true);
        expect(childTransform.hitTest(hitScreen, 0)).toBe(true);
        const flatLocal = new Vec2();
        expect(canvas.getLocalPosition(ev, child, flatLocal)).toBe(true);
        expect(flatLocal.x).toBeCloseTo(40, 3);
        expect(flatLocal.y).toBeCloseTo(40, 3);

        // Reflected + flat root (-0.01, 0.01, 0) also projects identically to (-0.01, 0.01, 0.01).
        panel.setScale(-0.01, 0.01, 0.01);
        const reflectedWorld3D = Vec3.transformMat4(new Vec3(), new Vec3(80, 40, 0), panel.worldMatrix);
        surface.prepareCollect?.(false);
        const ndcReflected3D = Vec3.transformMat4(new Vec3(), reflectedWorld3D, activeTarget!.projection.matViewProj);
        panel.setScale(-0.01, 0.01, 0);
        const reflectedWorldFlat = Vec3.transformMat4(new Vec3(), new Vec3(80, 40, 0), panel.worldMatrix);
        surface.prepareCollect?.(false);
        expect(surface.mesh!.renderer.enabled).toBe(true);
        const ndcReflectedFlat = Vec3.transformMat4(new Vec3(), reflectedWorldFlat, activeTarget!.projection.matViewProj);
        expect(ndcReflectedFlat.x).toBeCloseTo(ndcReflected3D.x, 5);
        expect(ndcReflectedFlat.y).toBeCloseTo(ndcReflected3D.y, 5);

        // Collapsed XY root (scale.x = 0) disables RT and rejects picking consistently.
        panel.setScale(0, 0.01, 0.01);
        surface.prepareCollect?.(false);
        expect(surface.mesh!.renderer.enabled).toBe(false);
        expect(panelTransform.hitTest(centerScreen, 0)).toBe(false);
        panel.setScale(0.01, 0.01, 0.01);
        beginCollectSpy.mockRestore();

        // Near-singular Canvas root (UISkew(45, 45) + Z rotation) disables RT projection consistently with picking.
        const rootSkew = panel.addComponent(UISkew)!;
        panel.setRotationFromEuler(0, 0, 30);
        rootSkew.x = 45;
        rootSkew.y = 45;
        surface.prepareCollect?.(false);
        expect(surface.mesh!.renderer.enabled).toBe(false);
        expect(panelTransform.hitTest(centerScreen, 0)).toBe(false);
        rootSkew.y = 0;
        surface.prepareCollect?.(false);
        expect(surface.mesh!.renderer.enabled).toBe(true);
    } finally {
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P2 (RT): destroying carrier does not rebuild inside NODE_DESTROYED and retries safely on later update', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-p2-carrier-deferred-destroy-rt');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const device = root.device;
    const caps = device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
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
            throw new Error('simulated RT rebuild createInputAssembler failure');
        }
        return origCreateIA(info);
    });

    try {
        const panelTransform = panel.getComponent(UITransform)!;
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(true);

        firstCarrier.destroy();
        expect(() => CCObject._deferredDestroy()).not.toThrow();
        expect(firstCarrier.isValid).toBe(false);
        expect(surface.mesh!.node).toBeNull();
        expect(surface.mesh!.renderer).toBeNull();
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(false);
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);
        expect(failIA).toBe(true);

        expect(() => batcher.update()).not.toThrow();
        expect(failIA).toBe(false);
        expect(surface.mesh!.node).toBeNull();
        expect(surface.mesh!.renderer).toBeNull();
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(false);
        expect(() => CCObject._deferredDestroy()).not.toThrow();
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);

        expect(() => batcher.update()).not.toThrow();
        expect(surface.mesh!.node?.isValid).toBe(true);
        expect(panel.getComponentsInChildren(MeshRenderer)).toHaveLength(1);
        expect(renderScene.models).toHaveLength(1);
        expect(panelTransform.hitTest(new Vec2(400, 300), 0)).toBe(true);
        expect(panel.children).toContain(uiChild);
        expect(uiChild.parent).toBe(panel);
    } finally {
        iaSpy.mockRestore();
        walkSpy.mockRestore();
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});

test('PR562-P1 (RT): hiding an overlapping WORLD child with Layers.Enum.NONE passes clicks to the node beneath and restores on re-show', () => {
    const stub = stubRtSurfaceEffect();
    const scene = new Scene('pr562-p1-none-layer-rt');
    director.runSceneImmediate(scene);
    const root = director.root!;
    const caps = root.device.capabilities as { maxTextureSize: number };
    const prevMaxTex = caps.maxTextureSize;
    caps.maxTextureSize = 4096;
    if (!root.batcher2D) (root as unknown as { _batcher: Batcher2D })._batcher = new Batcher2D(root);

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
        tapCenter(84);
        expect(hits).toEqual(['red']);

        hits.length = 0;
        red.layer = Layers.Enum.NONE;
        expect(red.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(false);
        expect(green.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(true);
        tapCenter(85);
        expect(hits).toEqual(['green']);

        hits.length = 0;
        red.layer = Layers.Enum.UI_2D;
        expect(red.getComponent(UITransform)!.hitTest(new Vec2(400, 300), 0)).toBe(true);
        tapCenter(86);
        expect(hits).toEqual(['red']);
    } finally {
        panel.destroy();
        camNode.destroy();
        CCObject._deferredDestroy();
        caps.maxTextureSize = prevMaxTex;
        stub.mockRestore();
        jest.restoreAllMocks();
    }
});
