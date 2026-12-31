import { Label, SpriteFrame, UITransform } from '../../cocos/2d';
import { ttf } from '../../cocos/2d/assembler/label/ttf';
import { uiRendererManager } from '../../cocos/2d/framework/ui-renderer-manager';
import { RenderData } from '../../cocos/2d/renderer/render-data';
import { DynamicAtlasManager, dynamicAtlasManager as atlas } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../cocos/asset/assets';
import { Node } from '../../cocos/scene-graph/node';

// Simulate an already painted quad. Use the real TTF UV writer and texture hash
// without allocating a canvas or a GPU vertex buffer in Jest.
function makeLabel (): Label {
    const label = new Node().addComponent(Label)!;
    const frame = new SpriteFrame();
    const source = new Texture2D();
    source.create(16, 16);
    frame.texture = source;
    frame.packable = true;
    const data = Object.assign(Object.create(RenderData.prototype), {
        chunk: { vb: new Float32Array(36), bufferId: 1 },
        _floatStride: 9,
        _data: [{}, {}, {}, {}],
        layer: 1,
        textureDirty: true,
        vertDirty: false,
    });
    Object.assign(label, {
        _assembler: ttf,
        _cacheMode: Label.CacheMode.BITMAP,
        _ttfSpriteFrame: frame,
        _texture: frame,
        _renderData: data,
    });
    label.textLayoutData.canvasSize.set(16, 16);
    atlas.packToDynamicAtlas(label, frame);
    ttf.updateUVs(label);
    data.updateRenderData(label, frame);
    uiRendererManager.addRenderer(label);
    return label;
}

function dispose (labels: Label[]): void {
    for (const label of labels) {
        uiRendererManager.removeRenderer(label);
        Object.assign(label, { _renderData: null });
        label.onDestroy();
    }
}

function expectCurrent (label: Label): void {
    const data = label.renderData!;
    const frame = label.ttfSpriteFrame!;
    expect(data.textureHash).toBe(frame.getHash());
    for (let i = 0; i < 8; i++) {
        expect(data.chunk.vb[3 + (i >> 1) * data.floatStride + i % 2]).toBeCloseTo(frame.uv[i]);
    }
}

test('static BITMAP quads track atlas reset, disable and re-enable without repainting', () => {
    const enabled = atlas.enabled;
    atlas.enabled = true;
    const a = makeLabel();
    const b = makeLabel();
    const repaint = jest.spyOn(ttf, 'updateProcessingData');
    try {
        const hash = a.renderData!.dataHash;
        expect(hash).toBe(b.renderData!.dataHash);
        atlas.enabled = false;
        uiRendererManager.updateAllDirtyRenderers();
        expectCurrent(a);
        expectCurrent(b);
        expect(a.renderData!.dataHash).not.toBe(b.renderData!.dataHash);
        atlas.enabled = true;
        uiRendererManager.updateAllDirtyRenderers();
        expectCurrent(a);
        expectCurrent(b);
        expect(a.ttfSpriteFrame!.original).toBeTruthy();
        expect(a.renderData!.dataHash).toBe(b.renderData!.dataHash);
        atlas.reset();
        expect(atlas.atlasCount).toBe(0);
        uiRendererManager.updateAllDirtyRenderers();
        expectCurrent(a);
        expectCurrent(b);
        expect(a.renderData!.dataHash).not.toBe(hash);
        expect(a.ttfSpriteFrame!.texture).toBe(b.ttfSpriteFrame!.texture);
        expect(repaint).not.toHaveBeenCalled();
    } finally {
        repaint.mockRestore();
        dispose([a, b]);
        atlas.enabled = enabled;
    }
});

test('reset skips independent atlases and unregistered or unpacked labels', () => {
    const enabled = atlas.enabled;
    atlas.enabled = true;
    const active = makeLabel();
    const inactive = makeLabel();
    const standalone = makeLabel();
    uiRendererManager.removeRenderer(inactive);
    const frame = standalone.ttfSpriteFrame!;
    atlas.deleteAtlasSpriteFrame(frame);
    frame._resetDynamicAtlasFrame();
    const refresh = jest.spyOn(active, 'updateRenderer');
    const skip = jest.spyOn(standalone, 'updateRenderer');
    try {
        const other = new DynamicAtlasManager();
        other.enabled = true;
        other.packToDynamicAtlas(standalone, frame);
        expect(frame.original).toBeTruthy();
        other.enabled = false;
        expect(frame.original).toBeNull();
        uiRendererManager.updateAllDirtyRenderers();
        expect(refresh).not.toHaveBeenCalled();
        expect(skip).not.toHaveBeenCalled();
        // Even if eligibility changes after packing, the old page must be unbound.
        active.ttfSpriteFrame!.packable = false;
        atlas.reset();
        uiRendererManager.updateAllDirtyRenderers();
        expectCurrent(active);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(skip).not.toHaveBeenCalled();
        expect(inactive.renderData!.textureDirty).toBe(false);
        expect(atlas.atlasCount).toBe(0);
    } finally {
        jest.restoreAllMocks();
        dispose([active, inactive, standalone]);
        atlas.enabled = enabled;
    }
});

test.each(['reset', 'disable', 'toggle'])('atlas %s before UI update refreshes queued and idle labels once', (action) => {
    const enabled = atlas.enabled;
    atlas.enabled = true;
    const queued = makeLabel();
    const idle = makeLabel();
    const updateQueued = jest.spyOn(queued, 'updateRenderer');
    const updateIdle = jest.spyOn(idle, 'updateRenderer');
    const repaint = jest.spyOn(ttf, 'updateProcessingData');
    try {
        uiRendererManager.markDirtyRenderer(queued);
        if (action === 'reset') {
            atlas.reset();
        } else {
            atlas.enabled = false;
            if (action === 'toggle') atlas.enabled = true;
        }
        uiRendererManager.updateAllDirtyRenderers();
        for (const label of [queued, idle]) {
            expectCurrent(label);
            expect(label.renderData!.textureDirty).toBe(false);
            expect(!!label.ttfSpriteFrame!.original).toBe(action !== 'disable');
        }
        expect(queued.renderData!.dataHash === idle.renderData!.dataHash).toBe(action !== 'disable');
        uiRendererManager.updateAllDirtyRenderers();
        expect(updateQueued).toHaveBeenCalledTimes(1);
        expect(updateIdle).toHaveBeenCalledTimes(1);
        expect(repaint).not.toHaveBeenCalled();
    } finally {
        jest.restoreAllMocks();
        dispose([queued, idle]);
        atlas.enabled = enabled;
    }
});

test.each(['unchanged', 'reset', 'disable', 'enable'])('atlas %s preserves pending text when a size callback removes a sibling', (action) => {
    const enabled = atlas.enabled;
    atlas.enabled = action !== 'enable';
    const first = makeLabel();
    const trigger = new Node().addComponent(Label)!;
    const pending = new Node().addComponent(Label)!;
    uiRendererManager.addRenderer(trigger);
    uiRendererManager.addRenderer(pending);
    const refresh = jest.spyOn(first, 'updateRenderer');
    const update = jest.spyOn(pending, 'updateRenderer');
    trigger.node.once(Node.EventType.SIZE_CHANGED, () => uiRendererManager.removeRenderer(first));
    // Stand in for canvas layout, keeping the size event and dirty queue real.
    jest.spyOn(trigger, 'updateRenderer').mockImplementation(() => {
        trigger.node.getComponent(UITransform)!.setContentSize(180, 30);
    });
    try {
        if (action === 'reset') atlas.reset();
        if (action === 'disable') atlas.enabled = false;
        if (action === 'enable') atlas.enabled = true;
        trigger.string = 'Resize';
        pending.string = 'Longer text';
        uiRendererManager.updateAllDirtyRenderers();
        expect(first._internalId).toBe(-1);
        expect(refresh).toHaveBeenCalledTimes(action === 'unchanged' ? 0 : 1);
        expect(update).toHaveBeenCalledTimes(1);
        uiRendererManager.updateAllDirtyRenderers();
        expect(update).toHaveBeenCalledTimes(1);
    } finally {
        jest.restoreAllMocks();
        dispose([first, trigger, pending]);
        atlas.enabled = enabled;
    }
});

test('unregistering current and pending renderers preserves other work and allows re-registration', () => {
    const labels = ['current', 'removed', 'readded', 'pending'].map((name) => new Node(name).addComponent(Label)!);
    const [current, removed, readded] = labels;
    const updates: string[] = [];
    for (const label of labels) {
        uiRendererManager.addRenderer(label);
        uiRendererManager.markDirtyRenderer(label);
        jest.spyOn(label, 'updateRenderer').mockImplementation(() => {
            updates.push(label.node.name);
            if (label !== current) return;
            for (const item of [current, removed, readded]) uiRendererManager.removeRenderer(item);
            uiRendererManager.addRenderer(readded);
            uiRendererManager.markDirtyRenderer(readded);
            uiRendererManager.markDirtyRenderer(readded);
        });
    }
    try {
        uiRendererManager.updateAllDirtyRenderers();
        expect(updates).toEqual(['current', 'pending', 'readded']);
        uiRendererManager.updateAllDirtyRenderers();
        expect(updates).toHaveLength(3);
    } finally {
        jest.restoreAllMocks();
        dispose(labels);
    }
});
