import { offAndOn } from './rtl-feature-switch';
import { installCharLayoutEnv } from './char-layout-harness';
import { makeBitmapFont, layoutBitmap } from './bmfont-layout-harness';
import { HorizontalTextAlignment, Label } from '../../cocos/2d/components';
import { UITransform } from '../../cocos/2d';
import { RichText } from '../../cocos/2d/components/rich-text';
import { Node, Scene, director } from '../../exports/base';

beforeAll(installCharLayoutEnv);

function rich (text: string, width: number, mode: number) {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);
    const node = new Node('rt');
    scene.addChild(node);
    node.addComponent(UITransform);
    const r = node.addComponent(RichText);
    r.cacheMode = mode;
    r.fontSize = 40;
    r.horizontalAlign = HorizontalTextAlignment.CENTER;
    r.maxWidth = width;
    r.string = text;
    return {
        widths: (r as any)._linesWidth.slice() as number[],
        visible: node.children.filter((child) => child.getComponent(Label)!.string.trim().length > 0)
            .map((child) => child.position.x),
    };
}

test.each([Label.CacheMode.CHAR, Label.CacheMode.NONE])('standalone space after Arabic before a Latin word (mode %i)', (mode) => {
    const [off, on] = offAndOn(() => rich('مرحبا<color=#ff0000> </color>def', 30, mode));
    expect([off.visible, on.visible]).toEqual([[-15, -15], [-15, -15]]);
});

test.each([Label.CacheMode.CHAR, Label.CacheMode.NONE])('standalone space inside Latin text (mode %i)', (mode) => {
    const [off, on] = offAndOn(() => rich('abc<color=#ff0000> </color>def', 30, mode));
    expect([off.visible, on.visible]).toEqual([[-15, -15], [-15, -15]]);
});

test.each([[Label.CacheMode.NONE, 101], [Label.CacheMode.CHAR, 128]])(
    'visually separated outline pieces fit the width in mode %i',
    (mode, width) => {
        const layout = rich('<outline color=#ff0000 width=3>مرحبا abc</outline><color=#00ff00>def</color>', width, mode);
        expect(Math.max(...layout.widths)).toBeLessThanOrEqual(width);
    },
);

test('zero-advance LRM in a pure Latin BMFont string should not add spacing', () => {
    const glyph = { advance: 10, box: [0, 0, 10, 30] as [number, number, number, number] };
    const font = makeBitmapFont({ 65: glyph, 66: glyph, 0x200e: { advance: 0, box: [0, 0, 0, 0] } });
    const opts = { font, spacingX: 3 };
    expect(layoutBitmap('A\u200eB', opts).linesWidth).toEqual(layoutBitmap('AB', opts).linesWidth);
});

test('zero-advance LRM takes no spacing with or without the rtl feature', () => {
    const glyph = { advance: 10, box: [0, 0, 10, 30] as [number, number, number, number] };
    const font = makeBitmapFont({ 65: glyph, 66: glyph, 0x200e: { advance: 0, box: [0, 0, 0, 0] } });
    const opts = { font, spacingX: 3 };
    const [off, on] = offAndOn(() => layoutBitmap('A\u200eB', opts).linesWidth);
    expect(off).toEqual(layoutBitmap('AB', opts).linesWidth);
    expect(on).toEqual(layoutBitmap('AB', opts).linesWidth);
});

test.each([Label.CacheMode.CHAR, Label.CacheMode.NONE])('LTR segment positions restart after empty lines (mode %i)', (mode) => {
    const [off, on] = offAndOn(() => rich('a<color=#ff0000>b</color>\n\na<color=#ff0000>b</color>', 120, mode));
    expect(off).toEqual(on);
    expect(off.visible).toHaveLength(4);
    expect(off.visible[1]).toBeGreaterThan(off.visible[0]);
    expect(off.visible.slice(2)).toEqual(off.visible.slice(0, 2));
});
