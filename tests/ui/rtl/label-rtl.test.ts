import { Label, SpriteFrame } from '../../../cocos/2d';
import { RichText } from '../../../cocos/2d/components/rich-text';
import { discardClonedLabels, prepareRTLLabel } from '../../../cocos/2d/components/rtl/rich-text';
import { Color } from '../../../cocos/core';
import { drawBitmap, hit, layout, Options } from '../../../cocos/2d/assembler/label/rtl/layout';
import { clusters } from '../../../cocos/2d/assembler/label/rtl/text';
import { Atlas, DynamicAtlasTexture } from '../../../cocos/2d/utils/dynamic-atlas/atlas';
import { dynamicAtlasManager as atlas } from '../../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../../cocos/asset/assets';
import { Node } from '../../../cocos/scene-graph/node';
import { deserialize } from '../../../cocos/serialization/deserialize';
import { instantiate } from '../../../cocos/serialization/instantiate';

const style: Options = { fontSize: 20, lineHeight: 30, fontFamily: 'Arial', rich: true, align: 0, color: '#fff' };
const measure = (s: string): number => clusters(s).length * 10;

afterEach(() => jest.restoreAllMocks());

test('editor options and ccbuild agree on optional features and their dependencies', () => {
    const { features, constants } = require('../../../cc.config.json');
    const editor = require('../../../editor/engine-features/render-config.json').features;
    for (const key of ['rtl-label', 'rtl-rich-text']) {
        expect(editor[key].default).toBe(false);
        expect(features[key].dependentModules).toEqual(expect.arrayContaining(editor[key].dependencies));
    }
    expect(editor['rtl-rich-text'].dependencies).toEqual(expect.arrayContaining(['rtl-label', 'rich-text']));
    expect(constants.USE_RTL_LABEL.value).toBe(false);
    expect(constants.USE_RTL_RICH_TEXT.value).toBe(false);
    expect(features['rtl-label'].overrideConstants).toEqual({ USE_RTL_LABEL: true });
    expect(features['rtl-rich-text'].overrideConstants).toEqual({ USE_RTL_LABEL: true, USE_RTL_RICH_TEXT: true });
});

test('RTL is opt-in, serialized, and forces BITMAP only while active', () => {
    for (const ctor of [Label, RichText]) {
        const node = new Node();
        const text = ctor === Label ? node.addComponent(Label)! : node.addComponent(RichText)!;
        if (text instanceof Label) jest.spyOn(text, 'updateRenderData').mockImplementation(() => {});
        expect(ctor['__values__']).toContain('_rtl');
        expect(ctor['__values__']).not.toContain('rtl');
        const typeName = ctor === Label ? 'cc.Label' : 'cc.RichText';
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

test('only the paragraph renderer receives rich inputs and reuses them without an owner reference', () => {
    const parent = new Node();
    const rich = parent.addComponent(RichText)!;
    const plain = new Node().addComponent(Label)!;
    jest.spyOn(plain, 'updateRenderData').mockImplementation(() => {});
    plain.rtl = true;
    plain.rtl = false;
    for (const key of ['_rtlFontColor', '_rtlMaxWidth', '_rtlBitmap']) {
        expect(key in plain).toBe(false);
    }
    rich.maxWidth = 340;
    const label = prepareRTLLabel(rich);
    expect(label._rtlMaxWidth).toBe(340);
    expect(label._rtlFontColor).toBe(rich.fontColor);
    expect(Object.values(label)).not.toContain(rich);
    rich.maxWidth = 0;
    rich.fontColor = new Color(25, 120, 60, 0);
    expect(prepareRTLLabel(rich, label)).toBe(label);
    expect(label._rtlMaxWidth).toBe(0);
    expect(label._rtlFontColor).toBe(rich.fontColor);
    expect(Object.values(label)).not.toContain(rich);
    plain.node.destroy();
    parent.destroy();
});

test('a runtime copy discards the internal renderer but preserves a user label of the same name', () => {
    const parent = new Node();
    const rich = parent.addComponent(RichText)!;
    rich.fontColor = new Color(0, 0, 0, 0);
    const renderer = prepareRTLLabel(rich);
    const user = new Node(renderer.node.name);
    user.parent = parent;
    user.addComponent(Label);
    const copy = instantiate(parent);
    const [internalCopy, userCopy] = copy.children;
    expect('_rtlFontColor' in internalCopy.getComponent(Label)!).toBe(false);
    discardClonedLabels(parent);
    discardClonedLabels(copy);
    expect(internalCopy.active).toBe(false);
    expect(userCopy.active).toBe(true);
    expect(renderer.node.active).toBe(true);
    expect(user.active).toBe(true);
    parent.destroy();
    copy.destroy();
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
            const bitmap = drawBitmap(canvas, s, { ...style, rich: false, fixedWidth, align }, 1, 4096);
            expect(canvas.width).toBe(Math.max(1, fixedWidth));
            expect(bitmap.layout.lines.map(l => l.text)).toEqual(['بِ', '👩🏽‍💻', 'A']);
            expect(bitmap.layout.lines[0].x).toBe((bitmap.layout.width - 10) * align / 2);
            expect(bitmap.scale).toBe(1);
        }
    }
});

test('paragraph direction is independent of the leading character and physical alignment', () => {
    for (const align of [0, 1, 2]) {
        const { lines } = layout('ABC\r\nשלום\n123\nبِ👨‍👩‍👧‍👦', { ...style, rich: false, fixedWidth: 44, align }, measure);
        expect(lines.every(line => line.rtl)).toBe(true);
        expect(lines.map(line => line.x)).toEqual([5 * align, 0, 5 * align, 10 * align]);
    }
    const wrapped = layout('بِ👨‍👩‍👧‍👦A', { ...style, fixedWidth: 8 }, measure);
    expect(wrapped.lines.map(l => l.text)).toEqual(['بِ', '👨‍👩‍👧‍👦', 'A']);
    expect(layout('<u>ABC</u>', { ...style, rich: false }, measure).lines[0].text).toBe('<u>ABC</u>');
});

test('rich attributes preserve shaping, wrapped links and entity boundaries', () => {
    const parts = layout('<color=#fa1>سل</color>ام', style, measure);
    expect(parts.lines[0].text).toBe('سلام');
    expect(parts.lines[0].pieces.map(p => p.text)).toEqual(['ام', 'سل']);
    const doc = layout('<on click="go" param="42"><u>אב</u> גד</on><br/>A&amp;B', { ...style, align: 2, fixedWidth: 34 }, measure);
    expect(doc.lines.map(l => l.text)).toEqual(['אב', 'גד', 'A&B']);
    expect(hit(doc, 15, 15)).toEqual({ click: 'go', param: '42' });
    expect(hit(doc, 15, 35)?.click).toBe('go');
    expect(hit(doc, 9, 15)).toBeUndefined();
    expect(hit(doc, 30, 15)).toBeUndefined();
    expect(hit(doc, 15, 65)).toBeUndefined();
    expect(hit(layout('אב', style, measure), 15, 15)).toBeUndefined();
});

test('Label and RichText wrap joined Arabic words before splitting graphemes', () => {
    const widths = { 'ب': 28.535, 'ا': 8.281, 'با': 18.945, 'با ': 30.059, 'با با': 49.004 };
    const width = (s: string): number => widths[s] ?? measure(s);
    // A 30 px box with 4 px insets leaves 22 px for each joined word.
    const options = { ...style, fontSize: 40, fixedWidth: 30 };
    const plain = layout('با با', { ...options, rich: false }, width);
    const rich = layout('با <on click="buy">ب<color=#f00>ا</color></on>', options, width);
    for (const result of [plain, rich]) {
        expect(result.lines.map(l => [l.text, l.from, l.width])).toEqual([['با', 0, 18.945], ['با', 3, 18.945]]);
    }
    expect(hit(rich, 5, 45)?.click).toBe('buy');
    expect(hit(rich, 5, 15)).toBeUndefined();
    expect(rich.lines[1].pieces.map(p => p.color)).toEqual(['#f00', style.color]);
});

test('a joining boundary cannot swallow a neighboring color or link', () => {
    for (const [first, last] of [[28.535, 8.281], [8.281, 28.535]]) {
        const widths = { 'ب': first, 'ا': last, 'با': 18.945 };
        const width = (s: string): number => widths[s] ?? measure(s);
        const result = layout('ب<color=red click="go">ا</color>', style, width);
        const [left, right] = result.lines[0].pieces;
        expect(left).toMatchObject({ text: 'ا', color: '#ff0000', x: 0 });
        expect(left.width).toBeGreaterThan(0);
        expect(right).toMatchObject({ text: 'ب', color: style.color, x: left.width });
        expect(right.width).toBeGreaterThan(0);
        expect(right.x + right.width).toBeCloseTo(widths['با']);
        expect(hit(result, left.width / 2, 15)?.click).toBe('go');
        expect(hit(result, right.x + right.width / 2, 15)).toBeUndefined();
    }
});

test('invisible Arabic letter marks never acquire colored or clickable width', () => {
    const width = (s: string): number => measure(s.replace(/\u061c/g, ''));
    const mark = '<color=red click="hidden">\u061c</color>';
    for (const text of [mark + 'با', 'ب' + mark + 'ب', 'با' + mark]) {
        const line = layout(text, style, width).lines[0];
        expect(line.pieces.every(p => !p.link && p.color === style.color)).toBe(true);
        expect(line.pieces.reduce((total, p) => total + p.width, 0)).toBe(line.width);
    }
});

test('RTL honors short RGBA colors with and without the hash, including transparent black', () => {
    for (const literal of ['#f008', 'AbC1', '#0000', '#f00f']) {
        const result = layout(`<color=${literal} click="go">AB</color>`, style, measure);
        const color = result.lines[0].pieces[0].color;
        const expected = new Color().fromHEX(literal);
        expect(color).toBe(expected.toCSS(expected.a === 255 ? '#rrggbb' : '#rrggbbaa'));
        expect(hit(result, 5, 15)?.click).toBe('go');
    }
});

test('RTL preserves RichText named colors and inline click and param attributes', () => {
    const value = '<color=#ff0000 click="ping" param="42">مرحبا</color><br/>'
        + '<color=red>مرحبا</color><br/><u click="ping" param="a b">مرحبا</u>';
    const data = layout(value, style, measure);
    expect(data.lines.map(l => l.text)).toEqual(['مرحبا', 'مرحبا', 'مرحبا']);
    expect(data.lines[0].pieces[0].color).toBe('#ff0000');
    expect(data.lines[1].pieces[0].color).toBe('#ff0000');
    expect(data.lines[2].pieces[0].underline).toBe(true);
    expect(hit(data, 5, 15)).toEqual({ click: 'ping', param: '42' });
    expect(hit(data, 5, 45)).toBeUndefined();
    expect(hit(data, 5, 75)).toEqual({ click: 'ping', param: 'a b' });
});

test('RTL keeps quoted colors, nested links, bare breaks and literal unsupported markup', () => {
    const value = '<ON CLICK="buy" PARAM="42"><color="#0f0">AB<br><U>CD</U></color></ON>'
        + '<br/><size=30>E</size> <img src="icon"/> &lt;F&gt; &amp; 3 < 4';
    const data = layout(value, style, measure);
    expect(data.lines.map(l => l.text)).toEqual(['AB', 'CD', '<size=30>E</size> <img src="icon"/> <F> & 3 < 4']);
    expect(data.lines[1].pieces[0]).toMatchObject({ color: '#0f0', underline: true });
    expect(hit(data, 5, 45)).toEqual({ click: 'buy', param: '42' });
    expect(hit(data, 5, 75)).toBeUndefined();
});

test('replayed bidi controls preserve UTF-16 offsets, colors and hits after wrapping', () => {
    const width = (s: string): number => clusters(s.replace(/[\u200e\u200f\u2066-\u2069]/g, '')).length * 10;
    for (const isolate of [false, true]) {
        const start = isolate ? '\u2066' : '';
        const end = isolate ? '\u2069' : '';
        const value = '📱<br/>' + start + 'iPhone <on click="buy"><color=#f00>15</color></on> <u>Pro</u>' + end
            + '<br/><on click="other">15</on> Pro';
        const result = layout(value, { ...style, fixedWidth: 64 }, width);
        const line = result.lines[2];
        expect(line.from).toBe(('📱\n' + start + 'iPhone ').length);
        expect(line.pieces[0]).toMatchObject({ text: '15', x: 0, width: 20, color: '#f00' });
        expect(line.pieces.find(p => p.underline)).toMatchObject({ text: 'Pro', x: 30, width: 30 });
        expect(hit(result, 10, 75)?.click).toBe('buy');
        expect(hit(result, 50, 75)).toBeUndefined();
        expect(hit(result, 10, 105)).toBeUndefined();
        expect(hit(result, 50, 105)?.click).toBe('other');
    }
});

test('Canvas shapes the whole line on every color pass, with bounded backing resolution', () => {
    const painted: string[] = [];
    const ctx = {
        direction: 'inherit', measureText: (text: string) => ({ width: measure(text) }),
        save() {}, restore() {}, clearRect() {}, beginPath() {}, rect() {}, clip() {},
        fillText(text: string) { painted.push(text); },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const result = drawBitmap(canvas, '<color=#fff>سل</color><color=#f00>ام</color>', style, 2, 40);
    expect(ctx.direction).toBe('rtl');
    expect(painted).toEqual(['سلام', 'سلام']);
    expect(result.layout.lines).toHaveLength(1);
    expect(Math.max(canvas.width, canvas.height)).toBeLessThanOrEqual(40);
});

test('JSB clips color spans to the capped bitmap without writing into the next row', () => {
    const native = { direction: 'inherit', getTextDirection() { return this.direction; } };
    const ctx = {
        _nativeObj: native, font: '',
        measureText(text: string) { return { width: text.length * parseInt(this.font, 10) }; },
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: jest.fn(),
    };
    const canvas = { _data: {}, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const widths: number[] = [];
    const view = {
        width: 0, height: 0,
        getContext: () => ({ _nativeObj: native, clearRect() {}, fillText() {} }),
        get _data() {
            widths.push(this.width);
            // Simulate ink on the first scanline only, up to the viewport edge.
            const data = new Uint8ClampedArray(this.width * this.height * 4);
            data.fill(255, 0, this.width * 4);
            return { data };
        },
    };
    jest.spyOn(document, 'createElement').mockReturnValue(view as unknown as HTMLCanvasElement);
    const text = '<color=#f00>abcdefghijklmnopqrstuvwx</color><color=#00f>b</color>';
    const bitmap = drawBitmap(canvas, text, { ...style, fontSize: 10, lineHeight: 20 }, 1, 16);
    expect(bitmap.degraded).toBe(false);
    expect(canvas.width).toBe(16);
    expect(canvas.height).toBeGreaterThan(1);
    const pixels: Uint8ClampedArray = ctx.putImageData.mock.calls[0][0].data;
    expect(pixels[canvas.width * 4 - 1]).toBe(255);
    expect(pixels.slice(canvas.width * 4).some(Boolean)).toBe(false);
    expect(widths).toEqual([canvas.width]);

    // Backends that draw without reflow still read back only the color spans.
    widths.length = 0;
    drawBitmap(canvas, '<color=#f00>AB</color>CD', { ...style, fontSize: 10 }, 1, 4096);
    expect(widths).toEqual([21, 21]);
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
    const degraded = drawBitmap(canvas, '<color=#f00>123</color> ABC', style, 1, 4096);
    expect(drawn).toEqual(['123 ABC', '\u200f123 ABC']);
    expect(degraded.degraded).toBe(true);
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

// ICU visual-to-logical code point indices for forced RTL paragraphs. Collapse
// the references to the same grapheme boundaries as the Canvas paint spans.
test('mixed text, isolates, numbers and mirrored brackets keep their visual click targets', () => {
    const samples: [string, number[]][] = require('./visual-order.json');
    const visible = (unit: string): boolean => !/^[\u200b-\u200f\u00ad\u2060\ufeff\u202a-\u202e\u2066-\u2069\u061c]/u.test(unit);
    const width = (s: string): number => clusters(s).filter(visible).length * 10;
    for (const [text, indices] of samples) {
        const units = clusters(text);
        const map: number[] = [];
        const tagged = units.map((unit, i) => {
            for (const _ of unit) map.push(i);
            return '<on click="' + i + '">' + unit + '</on>';
        }).join('');
        const expected = [...new Set(indices.map(i => map[i]))].filter(i => visible(units[i]));
        const data = layout(tagged, style, width);
        const actual = expected.map((_, i) => Number(hit(data, i * 10 + 5, 10)?.click ?? -1));
        expect({ text, actual }).toEqual({ text, actual: expected });
    }
});

test('bounded rich text keeps insets inside the outer width for alignment, ink and hits', () => {
    const origins: number[] = [];
    const ctx = {
        direction: 'inherit', measureText: (text: string) => ({ width: measure(text) * 2 }),
        fillText(_text: string, x: number) { origins.push(x); }, clearRect() {},
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    for (const fixedWidth of [2, 24, 240]) {
        for (const align of [0, 1, 2]) {
            const bitmap = drawBitmap(canvas, '<on click="go">🇦🇪</on>', { ...style, fixedWidth, align }, 2, 4096);
            expect(canvas.width).toBe(fixedWidth * 2);
            const { horizontalInset, layout: data } = bitmap;
            expect(data.width + horizontalInset * 2).toBe(fixedWidth);
            const start = horizontalInset + (data.width - 10) * align / 2;
            expect(origins.pop()).toBe(start * 2);
            const center = fixedWidth < 10 ? fixedWidth / 2 : start + 5;
            expect(hit(data, center - horizontalInset, 15)?.click).toBe('go');
        }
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

test('a capped link uses post-hinting advances and keeps the original wrapped span offsets', () => {
    const ctx = {
        font: '', direction: 'inherit', clearRect() {}, fillText() {},
        measureText(text: string) {
            const size = parseInt(this.font);
            return { width: text.length * (size === 40 ? 40 : size - 1) };
        },
    };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    const result = drawBitmap(canvas, 'abcdef <on click="go">xy</on>', { ...style, fixedWidth: 124, align: 2 }, 2, 124);
    expect(result.layout.lines.map(l => l.text)).toEqual(['abcdef', 'xy']);
    expect(result.layout.lines[1].width).toBe(38);
    expect(hit(result.layout, 81, 45)).toBeUndefined();
    expect(hit(result.layout, 83, 45)?.click).toBe('go');
});
