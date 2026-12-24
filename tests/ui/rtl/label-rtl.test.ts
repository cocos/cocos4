import { Label, SpriteFrame } from '../../../cocos/2d';
import { drawBitmap, layout, Options } from '../../../cocos/2d/assembler/label/rtl/layout';
import { clusters } from '../../../cocos/2d/assembler/label/rtl/text';
import { Atlas, DynamicAtlasTexture } from '../../../cocos/2d/utils/dynamic-atlas/atlas';
import { dynamicAtlasManager as atlas } from '../../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../../cocos/asset/assets';
import { Node } from '../../../cocos/scene-graph/node';
import { deserialize } from '../../../cocos/serialization/deserialize';

const style: Options = { fontSize: 20, lineHeight: 30, fontFamily: 'Arial', align: 0, color: '#fff' };
const measure = (s: string): number => clusters(s).length * 10;

afterEach(() => jest.restoreAllMocks());

test('editor options and ccbuild agree on optional features and their dependencies', () => {
    const { features, constants } = require('../../../cc.config.json');
    const editor = require('../../../editor/engine-features/render-config.json').features;
    for (const key of ['rtl-label']) {
        expect(editor[key].default).toBe(false);
        expect(features[key].dependentModules).toEqual(expect.arrayContaining(editor[key].dependencies));
    }
    expect(constants.USE_RTL_LABEL.value).toBe(false);
    expect(features['rtl-label'].overrideConstants).toEqual({ USE_RTL_LABEL: true });
});

test('RTL is opt-in, serialized, and forces BITMAP only while active', () => {
    for (const ctor of [Label]) {
        const node = new Node();
        const text = node.addComponent(Label)!;
        if (text instanceof Label) jest.spyOn(text, 'updateRenderData').mockImplementation(() => {});
        expect(ctor['__values__']).toContain('_rtl');
        expect(ctor['__values__']).not.toContain('rtl');
        const typeName = 'cc.Label';
        expect(deserialize({ __type__: typeName }).rtl).toBe(false);
        expect(deserialize({ __type__: typeName, _rtl: true }).rtl).toBe(true);
        expect(text.rtl).toBe(false);
        text.cacheMode = Label.CacheMode.CHAR;
        text.rtl = true;
        expect(text.cacheMode).toBe(Label.CacheMode.BITMAP);
        text.cacheMode = Label.CacheMode.NONE;
        text.cacheMode = Label.CacheMode.CHAR;
        expect(text.cacheMode).toBe(Label.CacheMode.BITMAP);
        text.rtl = false;
        expect(text.cacheMode).toBe(Label.CacheMode.BITMAP);
        text.cacheMode = Label.CacheMode.CHAR;
        expect(text.cacheMode).toBe(Label.CacheMode.CHAR);
        node.destroy();
    }
});

test('plain letters and digits split individually while marks and ZWJ sequences stay intact', () => {
    const simple = 'USD 42 — שלום مرحبا ١٢٣ ۴۵۶';
    expect(clusters(simple)).toEqual(Array.from(simple));
    expect(clusters('بِשָ👩🏽‍💻!')).toEqual(['بِ', 'שָ', '👩🏽‍💻', '!']);
});

test('RESIZE_HEIGHT wraps even below the padding width and never splits or stretches one grapheme', () => {
    const s = 'بِ👩🏽‍💻A';
    const ctx = {
        direction: 'inherit', measureText: (text: string) => ({ width: measure(text) }),
        fillText() {}, clearRect() {},
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    for (const fixedWidth of [0, 2, 4, 9]) {
        for (const align of [0, 1, 2]) {
            const bitmap = drawBitmap(canvas, s, { ...style, fixedWidth, align }, 1, 4096);
            expect(canvas.width).toBe(Math.max(1, fixedWidth));
            expect(bitmap.layout.lines.map(l => l.text)).toEqual(['بِ', '👩🏽‍💻', 'A']);
            expect(bitmap.layout.lines[0].x).toBe((bitmap.layout.width - 10) * align / 2);
            expect(bitmap.scale).toBe(1);
        }
    }
});

test('paragraph direction is independent of the leading character and physical alignment', () => {
    for (const align of [0, 1, 2]) {
        const { lines } = layout('ABC\r\nשלום\n123\nبِ👨‍👩‍👧‍👦', { ...style, fixedWidth: 44, align }, measure);
        expect(lines.every(line => line.rtl)).toBe(true);
        expect(lines.map(line => line.x)).toEqual([5 * align, 0, 5 * align, 10 * align]);
    }
    const wrapped = layout('بِ👨‍👩‍👧‍👦A', { ...style, fixedWidth: 8 }, measure);
    expect(wrapped.lines.map(l => l.text)).toEqual(['بِ', '👨‍👩‍👧‍👦', 'A']);
    expect(layout('<u>ABC</u>', { ...style }, measure).lines[0].text).toBe('<u>ABC</u>');
});

test('native direction is set before measure, unsupported contexts use a direction mark', () => {
    const native = { direction: 'inherit', getTextDirection() { return this.direction; } };
    const drawn: string[] = [];
    const ctx = {
        _nativeObj: native, clearRect() {},
        measureText(text: string) {
            if (!drawn.length) expect(native.direction).toBe('rtl');
            return { width: measure(text) };
        },
        fillText(text: string) { drawn.push(text); },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    drawBitmap(canvas, '123 ABC', style, 1, 4096);
    native.getTextDirection = () => 'inherit';
    drawBitmap(canvas, '123 ABC', style, 1, 4096);
    expect(drawn).toEqual(['123 ABC', '\u200f123 ABC']);
});

test('only sources with their own border opt out of the four extra atlas writes', () => {
    const page = new Atlas(128, 128);
    const draw = jest.spyOn(DynamicAtlasTexture.prototype, 'drawTextureAt').mockImplementation(() => {});
    const prev = atlas.textureBleeding;
    atlas.textureBleeding = true;
    try {
        for (const border of [false, true, false]) {
            const texture = new Texture2D();
            texture.create(16, 16);
            const frame = new SpriteFrame();
            frame.texture = texture;
            frame._hasAtlasBorder = border;
            draw.mockClear();
            expect(page.insertSpriteFrame(frame)).not.toBeNull();
            expect(draw).toHaveBeenCalledTimes(border ? 1 : 5);
            frame.destroy();
            texture.destroy();
        }
    } finally {
        atlas.textureBleeding = prev;
        page.destroy();
    }
});

test('only the marked outer lines extend the bitmap beyond its line boxes', () => {
    const ctx = {
        direction: 'inherit', textBaseline: '', clearRect() {}, fillText() {},
        measureText(text: string) {
            return { width: 20, actualBoundingBoxAscent: text === 'أَ' ? 41 : 20,
                actualBoundingBoxDescent: text === 'يِ' ? 33 : 12 };
        },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const draw = (s: string) => drawBitmap(canvas, s, { ...style, lineHeight: 20 }, 2, 4096);
    const plain = draw('A\nB');
    expect([plain.padding, plain.height, plain.width]).toEqual([2, 44, 14]);
    const both = draw('أَ\nيِ');
    expect([both.padding, both.height, both.width]).toEqual([11, 58, 14]);
    expect([canvas.width, canvas.height]).toEqual([28, 116]);
    expect(both.layout.lineHeight).toBe(20);
    expect(draw('يِ\nأَ').height).toBe(plain.height);
});

test('precomposed Arabic letters get the same outer ink protection as their decomposed forms', () => {
    const metrics = { width: 60, actualBoundingBoxAscent: 49, actualBoundingBoxDescent: 22 };
    const ctx = {
        direction: 'inherit',
        clearRect: jest.fn(),
        fillText: jest.fn(),
        measureText: jest.fn().mockReturnValue(metrics),
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const options = { ...style, fontSize: 40, lineHeight: 40 };
    const draw = (text: string): ReturnType<typeof drawBitmap> => drawBitmap(canvas, text, options, 2, 4096);
    expect(draw('احمد').padding).toBe(4);
    for (const text of ['أحمد', 'الأصدقاء', 'آثار', 'مؤمن', 'إلى', 'قارئ']) {
        const bitmap = draw(text);
        expect(bitmap.padding).toBe(5);
        expect(bitmap.height).toBe(draw(text.normalize('NFD')).height);
    }
    metrics.actualBoundingBoxAscent = 44;
    expect(draw('أحمد').padding).toBe(4);
});

test('JSB without ink bounds protects stacked marks and leaves ordinary text unchanged', () => {
    const ctx = {
        _nativeObj: {}, clearRect() {}, fillText() {},
        measureText() { return { width: 30 }; },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const plain = drawBitmap(canvas, 'مرحبا', style, 1, 4096);
    const marked = drawBitmap(canvas, 'اللَّهُ', style, 1, 4096);
    expect(plain.height).toBe(34);
    expect(drawBitmap(canvas, 'أحمد', style, 1, 4096).height).toBe(plain.height);
    expect(drawBitmap(canvas, 'أَحمد', style, 1, 4096).padding).toBe(marked.padding);
    expect(marked.padding).toBeGreaterThan(plain.padding);
    expect(marked.width).toBe(plain.width);
});

test('capped bitmaps use the final integer font advances without changing logical dimensions', () => {
    const ctx = {
        font: '', direction: 'inherit', clearRect() {}, fillText() {},
        measureText(text: string) {
            const size = parseInt(this.font);
            // A nominally fitting 19 px font actually overflows on this host.
            return { width: text.length * (size === 19 ? 21 : size) };
        },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const result = drawBitmap(canvas, 'abcdefghij\nxy', { ...style, align: 2 }, 2, 200);
    expect(ctx.font).toBe('18px Arial');
    expect(result.scale).toBe(0.9);
    expect([result.width, result.height]).toEqual([204, 64]);
    expect([canvas.width, canvas.height]).toEqual([184, 58]);
    expect(result.layout.lines.map(l => [l.text, l.x])).toEqual([['abcdefghij', 0], ['xy', 160]]);
});
