import { HorizontalTextAlignment, Overflow } from "../../cocos/2d/components";
import {
    CHAR_LAYOUT_OVERFLOWS, CHAR_LAYOUT_TEXTS, CharLayout, installCharLayoutEnv, layoutChar,
} from "./char-layout-harness";

// Layout of text in cache mode CHAR that has no right-to-left or joining script in it. Writing direction and word
// caching (contextual scripts) must not change any of it.
//
// `parsedString` holds the text of every line. `\r` is not a letter of any line.

beforeAll(installCharLayoutEnv);

// what the layout comes down to, in the order the letters are read in
function snapshotOf (layout: CharLayout): unknown {
    return {
        string: layout.string,
        overflow: layout.overflow,
        wrap: layout.wrap,
        align: layout.align,
        spacingX: layout.spacingX,
        box: layout.box,
        parsedString: layout.parsedString,
        size: layout.size,
        fontSize: layout.fontSize,
        linesWidth: layout.linesWidth,
        linesOffsetX: layout.linesOffsetX,
        letters: layout.letters.filter((letter) => letter.valid).map((letter) => [letter.char, letter.x, letter.y, letter.line]),
    };
}

const TEXTS = CHAR_LAYOUT_TEXTS;
const OVERFLOWS = CHAR_LAYOUT_OVERFLOWS;

test('CHAR mode layout of left-to-right text', () => {
    const result: unknown[] = [];
    for (const [name, text] of TEXTS) {
        for (const [overflow, wrap] of OVERFLOWS) {
            for (const align of [HorizontalTextAlignment.LEFT, HorizontalTextAlignment.CENTER, HorizontalTextAlignment.RIGHT]) {
                for (const spacingX of [0, 2]) {
                    const layout = layoutChar(text, { overflow, wrap, align, spacingX });
                    // every letter of the text is in the string of its line, in the order the text is read in: the
                    // first letter of a line is a letter of that line, and a line without a letter is an empty line
                    expect(layout.parsedString.join('')).toBe(text.replace(/[\r\n]/g, ''));
                    result.push({ name, ...snapshotOf(layout) as object });
                }
            }
        }
    }

    expect(result).toMatchSnapshot();
});

test('a symbol outside the basic multilingual plane adds no letter spacing beyond the ones before it', () => {
    // the units of the text are its symbols: the UTF-16 units of a symbol are not units of their own
    const text = 'a\u{1F43B}b';
    const layout = layoutChar(text, { overflow: Overflow.NONE, spacingX: 2 });

    expect(layout.size[0]).toBe(10 + 24 + 10 + 2 * 2);
    expect(layout.letters.map((letter) => [letter.char, letter.x])).toEqual([['a', 0], ['\u{1F43B}', 12], ['b', 38]]);

    // nor does it push the last word of a line to the next line
    const wrapped = layoutChar('a\u{1F43B} cd', { overflow: Overflow.CLAMP, width: 67, spacingX: 2 });

    expect(wrapped.linesWidth).toEqual([67]);
    expect(wrapped.letters.map((letter) => letter.line)).toEqual([0, 0, 0, 0, 0]);
});

test('a space that ends a line made by wrapping does not make a label shrink its text', () => {
    // "ab " is 25 wide with the space and 20 without; the node is 22 wide and holds two lines of 40
    const layout = layoutChar('ab cd', { overflow: Overflow.SHRINK, width: 22, height: 80 });

    expect(layout.fontSize).toBe(40);
    expect(layout.parsedString).toEqual(['ab ', 'cd']);
    expect(layout.linesWidth).toEqual([20, 20]);
    expect(layout.size).toEqual([22, 80]);
});
