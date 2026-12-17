import { UITransform } from '../../cocos/2d';
import { HorizontalTextAlignment, Label, Overflow } from '../../cocos/2d/components';
import { RichText } from '../../cocos/2d/components/rich-text';
import { Node, Scene, director } from '../../exports/base';
import { installCharLayoutEnv, layoutChar } from './char-layout-harness';
import { fontOfOracle, layoutBitmap, makeBitmapFont, readLayoutOracle } from './bmfont-layout-harness';

beforeAll(installCharLayoutEnv);

function arial () {
    return fontOfOracle(readLayoutOracle('arial-40.json'));
}

function rich (text: string, width: number, mode = Label.CacheMode.CHAR) {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);
    const node = new Node('rt');
    scene.addChild(node);
    node.addComponent(UITransform);
    const r = node.addComponent(RichText);
    r.cacheMode = mode;
    r.fontSize = 40;
    r.horizontalAlign = HorizontalTextAlignment.LEFT;
    r.maxWidth = width;
    r.string = text;
    return {
        directions: (r as any)._linesRtl.slice() as boolean[],
        widths: (r as any)._linesWidth.slice() as number[],
        pieces: node.children.map((child) => child.getComponent(Label)!.string),
    };
}

test.each([['مُحَمَّد', 36], ['سَلَام', 42]] as const)('BMFont does not move the marks of %s to the next line', (text, width) => {
    const { parsedString } = layoutBitmap(text, { font: arial(), overflow: Overflow.RESIZE_HEIGHT, width });
    expect(parsedString.join('')).toEqual(text);
    expect(parsedString.filter((s) => /^[\u064b-\u065f]/.test(s))).toEqual([]);
});

test('BMFont RTL spacing is only charged between tiles', () => {
    const options = { font: arial(), spacingX: 3, width: 66 };
    expect(layoutBitmap('سلام', options).linesWidth[0]).toBeLessThanOrEqual(options.width);
    expect(layoutBitmap('سلام', { ...options, overflow: Overflow.RESIZE_HEIGHT }).parsedString).toEqual(['سلام']);
});

test('CHAR RTL spacing is only charged between tiles', () => {
    const options = { spacingX: 3, width: 23 };
    expect(layoutChar('ب ب', options).linesWidth).toEqual([23]);
    expect(layoutChar('ب ب', { ...options, overflow: Overflow.RESIZE_HEIGHT }).parsedString).toEqual(['ب ب']);
});

test('BMFont NONE sizes a line with a final mark from the reordered glyphs', () => {
    const font = arial();
    const layout = layoutBitmap('أهلاً', { font });
    const right = Math.max(...layout.letters.filter((l) => l.valid).map((l) =>
        l.x + font.fontDefDictionary.letterDefinitions[l.tile.codePointAt(0)!].w));
    expect(layout.linesWidth[0]).toBeCloseTo(right, 2);
    expect(layout.box[0]).toBeCloseTo(right, 1);
});

test('BMFont retains LRM when the atlas has no tile for it', () => {
    const glyphs = Object.fromEntries(Array.from('A ١٢B', (c) => [c.codePointAt(0), { advance: 10, box: [0, 0, 10, 30] }]));
    const layout = layoutBitmap('A ١\u200e ٢ B', { font: makeBitmapFont(glyphs) });
    const tiles = layout.letters.filter((l) => l.valid).sort((a, b) => a.x - b.x).map((l) => l.tile);
    // ICU, base level 0, with direction controls removed after reordering.
    expect(tiles.join('')).toBe('A ١ ٢ B');
});

test.each([
    [null, 'A ٢ ١ B'],
    ['\u200e', 'A ١ ٢ B'],
    ['\u200f', 'A ٢ ١ B'],
    ['\u061c', 'A ٢ ١ B'],
] as const)('BMFont orders Arabic-Indic digits with a %s direction mark as ICU does', (mark, expected) => {
    const glyphs = Object.fromEntries(Array.from('A ١٢B', (c) => [c.codePointAt(0), { advance: 10, box: [0, 0, 10, 30] }]));
    const text = `A ١${mark ?? ''} ٢ B`;
    const layout = layoutBitmap(text, { font: makeBitmapFont(glyphs) });
    const tiles = layout.letters.filter((l) => l.valid).sort((a, b) => a.x - b.x).map((l) => l.tile);
    expect(tiles.join('')).toBe(expected);
});

test('RichText preserves a whole emoji at the wrap boundary after a style change', () => {
    const { pieces } = rich('مرحبا <color=#00ff00>😀 كلمة</color>', 60);
    expect(pieces.some((s) => s.includes('😀'))).toBe(true);
});

test('RichText preserves a whole family emoji at the wrap boundary after a style change', () => {
    const family = '👨‍👩‍👧‍👦';
    const { pieces } = rich(`مرحبا <color=#00ff00>${family} كلمة</color>`, 60);
    expect(pieces.some((s) => s.includes(family))).toBe(true);
});

test('RichText AUTO ignores a directional isolate across a color change', () => {
    const plain = rich('\u2066abc\u2069 مرحبا', 0);
    expect(plain.directions).toEqual([true]);
    expect(rich('\u2066<color=#00ff00>abc</color>\u2069 مرحبا', 0).directions).toEqual(plain.directions);
});

test.each([60, 65])('RichText soft wrap at %i does not gain a space from adding color', (width) => {
    const plain = rich('مرحبا الله أكبر', width);
    expect(plain.widths).toEqual([59, 24]);
    expect(rich('مرحبا <color=#00ff00>الله أكبر</color>', width).widths).toEqual(plain.widths);
});

test('RichText soft wrap keeps the indentation of an explicit line break', () => {
    const plain = rich('مرحبا\n  الله أكبر', 60);
    const colored = rich('مرحبا\n  <color=#00ff00>الله أكبر</color>', 60);
    expect(plain.widths).toEqual([30, 34, 24]);
    expect(colored.widths).toEqual(plain.widths);
});

test.each([
    [Label.CacheMode.NONE, 71],
    [Label.CacheMode.CHAR, 98],
])('RichText cache mode %i fits maxWidth after bidi splitting an outlined run', (mode, width) => {
    const { widths } = rich('<outline color=#ff0000 width=3>مرحبا abc</outline>', width, mode);
    expect(Math.max(...widths)).toBeLessThanOrEqual(width);
});

test('RichText fits maxWidth after bidi splitting an italic run', () => {
    const { widths } = rich('<i>مرحبا abc</i>', 74, Label.CacheMode.NONE);
    expect(Math.max(...widths)).toBeLessThanOrEqual(74);
});

test.each([20, 80])('BMFont at %i px clips to the lower half of the tile', (size) => {
    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    const label = node.addComponent(Label);
    label.string = '';
    label.font = makeBitmapFont({ 0x628: { advance: 20, box: [0, -10, 20, 30] } });
    label.overflow = Overflow.CLAMP;
    label.enableWrapText = false;
    label.verticalAlign = Label.VerticalAlign.BOTTOM;
    label.fontSize = label.lineHeight = size;
    label.string = 'ب';
    transform.setContentSize(250, size / 2);
    label.updateRenderData(true);
    const data = label.renderData!.data;
    expect(data.length).toBe(4);
    expect(Math.min(...data.map((v) => v.v * 512))).toBeCloseTo(20);
    expect(Math.max(...data.map((v) => v.v * 512))).toBeCloseTo(40);
});
