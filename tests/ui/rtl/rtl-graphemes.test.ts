import { drawBitmap, wrapTTF as wrap } from '../../../cocos/2d/assembler/label/rtl/layout';
import { createRTLMeasure, resetDirection } from '../../../cocos/2d/assembler/label/rtl/text';

const advance = (s: string): number => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').length * 10;

test('a joined Arabic word can be narrower than its first grapheme, including in SHRINK trials', () => {
    // CoreText, Arial 40 px. The initial form of beh is much narrower than its isolated form.
    const widths = { 'ب': 28.535, 'ا': 8.281, 'با': 18.945, 'با ': 30.059, 'با ب': 58.594, 'با با': 49.004 };
    const measure = (s: string): number => widths[s] ?? advance(s);
    const lines: string[] = [];
    expect(wrap('با با', 22, measure, lines)).toBe(2);
    expect(lines).toEqual(['با', 'با']);
    expect(wrap('با با', 22, measure)).toBe(2);
    expect(wrap('ب', 22, measure)).toBe(Infinity);
    // The same non-monotonicity can occur after a word already fits on the line.
    const pair: string[] = [];
    expect(wrap('با با با', 50, measure, pair)).toBe(2);
    expect(pair).toEqual(['با با', 'با']);
});

test('an oversized first grapheme can join its neighbor inside a word or its remaining suffix', () => {
    const widths = { 'ب': 28.535, 'ا': 8.281, 'با': 18.945, 'ر': 19.551, 'رب': 48.086, 'ربا': 38.496, 'بابا': 37.891 };
    const measure = (s: string): number => widths[s] ?? advance(s);
    for (const [word, first] of [['بابا', 'با'], ['ربا', 'ر']]) {
        const lines: string[] = [];
        expect(wrap(word, 22, measure, lines)).toBe(2);
        expect(lines).toEqual([first, 'با']);
        expect(wrap(word, 22, measure)).toBe(2);
    }
});

test('a long unbreakable word does not measure its entire remaining suffix for every line', () => {
    const text = 'ب'.repeat(512);
    let measured = 0;
    expect(wrap(text, 10, (s) => {
        measured += s.length;
        return advance(s);
    })).toBe(text.length);
    expect(measured).toBeLessThan(text.length * 10);
    // Even when every isolated letter overflows, only a bounded prefix is retried.
    measured = 0;
    const pairs: string[] = [];
    expect(wrap(text, 9, (s) => {
        measured += s.length;
        return s.length === 2 ? 8 : advance(s);
    }, pairs)).toBe(text.length / 2);
    expect(measured).toBeLessThan(text.length * 10);
});

test('soft wraps retain strong direction, nested isolates and embeddings without crossing paragraph breaks', () => {
    const lines = (text: string): string[] => {
        const result: string[] = [];
        expect(wrap(text, 60, advance, result)).toBe(result.length);
        return result;
    };
    expect(lines('iPhone 15 Pro')).toEqual(['iPhone', '\u200e15 Pro']);
    expect(lines('ABCDEF 123456 15 Pro')).toEqual(['ABCDEF', '\u200e123456', '\u200e15 Pro']);
    expect(lines('مرحبا 15 Pro')).toEqual(['مرحبا', '15 Pro']);
    expect(lines('ABCDEF فأرة 15 Pro')).toEqual(['ABCDEF', 'فأرة', '15 Pro']);
    for (const start of ['\u2066', '\u2068', '\u202a']) {
        const end = start === '\u202a' ? '\u202c' : '\u2069';
        expect(lines(start + 'iPhone 15 Pro' + end + ' 99 USD')).toEqual([
            start + 'iPhone', (start === '\u2068' ? '\u2066' : start) + '15 Pro' + end, '99 USD',
        ]);
    }
    expect(lines('\u2067\u2066iPhone 15 Pro\u2069\u2069 99 USD')).toEqual([
        '\u2067\u2066iPhone', '\u2067\u206615 Pro\u2069\u2069', '99 USD',
    ]);
});

test('styled RTL measures with the current trial font and the native direction fallback', () => {
    const native = { direction: 'inherit', getTextDirection: jest.fn(() => 'inherit') };
    const ctx = {
        _nativeObj: native, size: 40,
        measureText(text: string) {
            expect(text).toBe('\u200fT.');
            return { width: this.size };
        },
    };
    const measure = createRTLMeasure(ctx as unknown as CanvasRenderingContext2D);
    expect(measure('T.')).toBe(40);
    ctx.size = 20;
    expect(measure('T.')).toBe(20);
    expect(native.getTextDirection).toHaveBeenCalledTimes(1);
});

test('select the JSB direction once per measurement and paint pass, including after resize', () => {
    const writes: string[] = [];
    let direction = 'inherit';
    const native = {
        set direction(value: string) { writes.push(value); direction = value; },
        getTextDirection: jest.fn(() => direction),
    };
    const ctx = {
        _nativeObj: native, clearRect() {},
        measureText: jest.fn((text: string) => ({ width: advance(text) })),
        fillText: jest.fn((text: string) => { expect(direction).toBe('rtl'); }),
    };
    const canvas = { getContext: () => ctx, set width(value: number) { direction = 'inherit'; } } as unknown as HTMLCanvasElement;
    const style = { fontSize: 20, lineHeight: 30, fontFamily: 'Arial', fixedWidth: 64, rich: false, align: 0, color: '#fff' };
    drawBitmap(canvas, 'iPhone 15 Pro\n15 Pro\n' + 'مرحبا '.repeat(40), style, 1, 4096);
    expect(ctx.fillText.mock.calls.slice(0, 3).map(call => call[0])).toEqual(['iPhone', '\u200e15 Pro', '15 Pro']);
    expect(ctx.measureText.mock.calls.length).toBeGreaterThan(100);
    expect(native.getTextDirection).toHaveBeenCalledTimes(2);
    resetDirection(canvas.getContext('2d')!);
    expect(writes).toEqual(['rtl', 'rtl', 'inherit']);
});

// Load a fresh copy so an Intl.Segmenter cached by another test cannot hide
// the native fallback. Restore the host before running any assertions.
test('native wrapping pairs regional indicators and restarts after a separator', () => {
    const saved = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    let clusters: typeof import('../../../cocos/2d/assembler/label/rtl/text').clusters;
    let wrapTTF: typeof import('../../../cocos/2d/assembler/label/rtl/layout').wrapTTF;
    let layout: typeof import('../../../cocos/2d/assembler/label/rtl/layout').layout;
    try {
        Object.defineProperty(Intl, 'Segmenter', { configurable: true, value: undefined });
        jest.isolateModules(() => {
            ({ clusters } = require('../../../cocos/2d/assembler/label/rtl/text'));
            ({ layout, wrapTTF } = require('../../../cocos/2d/assembler/label/rtl/layout'));
            clusters('🇦🇪');
        });
    } finally {
        if (saved) Object.defineProperty(Intl, 'Segmenter', saved);
        else Reflect.deleteProperty(Intl, 'Segmenter');
    }
    expect(clusters!('🇦🇪🇸🇦🇧!🇯🇵🇦🇧')).toEqual(['🇦🇪', '🇸🇦', '🇧', '!', '🇯🇵', '🇦🇧']);
    expect(clusters!('🇦-🇧🇨بِ👩🏽‍💻')).toEqual(['🇦', '-', '🇧🇨', 'بِ', '👩🏽‍💻']);
    const style = { fontSize: 32, lineHeight: 46, fontFamily: 'Arial', fixedWidth: 8, rich: false, align: 0, color: '#fff' };
    const measure = (s: string): number => Array.from(s).length * 16;
    const lines: string[] = [];
    expect(wrapTTF!('🇦🇪🇸🇦', 8, measure)).toBe(Infinity);
    expect(wrapTTF!('🇦🇪🇸🇦', 32, measure, lines)).toBe(2);
    expect(lines).toEqual(['🇦🇪', '🇸🇦']);
    const result = layout!('🇦🇪🇸🇦A', style, measure);
    expect(result.lines.map(line => line.text)).toEqual(['🇦🇪', '🇸🇦', 'A']);
});
