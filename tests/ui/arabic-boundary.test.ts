import { offAndOn } from './rtl-feature-switch';
import { installCharLayoutEnv, layoutChar } from './char-layout-harness';
import { makeBitmapFont, layoutBitmap } from './bmfont-layout-harness';
import { HorizontalTextAlignment, Label, Overflow } from '../../cocos/2d/components';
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

describe.each([Label.CacheMode.CHAR, Label.CacheMode.NONE])('RichText in cache mode %i', (mode) => {
    test.each(['', '\nabc'])('coloring a trailing space must preserve line count before %j', (suffix) => {
        const widths = (space: string) => offAndOn(() => rich(`مرحبا${space}${suffix}`, 30, mode).widths);
        expect(widths('<color=#ff0000> </color>')).toEqual(widths(' '));
    });
});

test('CHAR treats LRM as a zero-width mark within a word during wrapping', () => {
    const lines = (s: string) => offAndOn(() => layoutChar(s, { width: 25, overflow: Overflow.RESIZE_HEIGHT }).parsedString);
    expect(lines('A B\u200eC')).toEqual(lines('A BC'));
});

test('BMFont treats LRM as a zero-width mark within a word during wrapping', () => {
    const glyph = { advance: 10, box: [0, 0, 10, 30] as [number, number, number, number] };
    const font = makeBitmapFont({ 32: glyph, 65: glyph, 66: glyph, 67: glyph, 0x200e: { advance: 0, box: [0, 0, 0, 0] } });
    const lines = (s: string) => offAndOn(() => layoutBitmap(s, { font, width: 30, overflow: Overflow.RESIZE_HEIGHT }).parsedString);
    expect(lines('A B\u200eC')).toEqual(lines('A BC'));
});
