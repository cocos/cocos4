import { Label, Overflow } from "../../cocos/2d/components";
import { view } from "../../cocos/ui/view";
import { Node, Scene, director } from "../../exports/base";
import {
    CHAR_LAYOUT_TEXTS, CharLayout, CharLayoutOptions, CharLetter, HorizontalTextAlignment, insertedTiles,
    installCharLayoutEnv, layoutChar, tileOf,
} from "./char-layout-harness";

// The layout of text in cache mode CHAR at the scales of the view. A letter is drawn on a canvas that is scaled by
// the view, and its tile is kept by the atlas; the layout is in the units of the node.

beforeAll(installCharLayoutEnv);

// Lays the labels of `run` out while the view is scaled by `scale`
function atScale<T> (scale: number, run: () => T): T {
    const spy = jest.spyOn(view, 'getScaleX').mockReturnValue(scale);
    try {
        return run();
    } finally {
        spy.mockRestore();
    }
}

// what the layout comes down to
function summaryOf (layout: CharLayout): unknown {
    return {
        parsedString: layout.parsedString,
        size: layout.size,
        fontSize: layout.fontSize,
        linesWidth: layout.linesWidth,
        linesOffsetX: layout.linesOffsetX,
        letters: layout.letters.filter((letter) => letter.valid).map((letter) => [letter.char, letter.x, letter.y, letter.line]),
    };
}

const CASES: [string, CharLayoutOptions][] = [
    ['Hello, World!', {}],
    ['The quick brown fox jumps over the lazy dog', { overflow: Overflow.CLAMP }],
    ['The quick brown fox jumps over the lazy dog', { overflow: Overflow.CLAMP, wrap: false }],
    ['The quick brown fox jumps over the lazy dog', { overflow: Overflow.CLAMP, width: 90, align: 1, spacingX: 2 }],
    // three lines at the size of the style in a node that holds two
    ['ab cd ef gh', { overflow: Overflow.SHRINK, width: 40, height: 80 }],
    ['123 456 789', { overflow: Overflow.SHRINK, wrap: false, width: 60, height: 30 }],
    ['ab cd ef gh', { overflow: Overflow.RESIZE_HEIGHT, width: 45 }],
];

test('the layout is the same at every scale of the view', () => {
    expect(view.getScaleX()).toBe(1);

    for (const [text, options] of CASES) {
        const one = summaryOf(layoutChar(text, options));
        const twice = summaryOf(atScale(2, () => layoutChar(text, options)));

        expect(twice).toEqual(one);
    }
});

test('a label that shrinks its text fits as many lines at a scale of 2 as at a scale of 1', () => {
    // "ab cd " and "ef gh" at the size of the style, 40, take three lines of 40 in a node 40 wide and 80 high;
    // shrunk to 35, they are two lines of 35
    const shrunk = atScale(2, () => layoutChar('ab cd ef gh', { overflow: Overflow.SHRINK, width: 40, height: 80 }));
    const firstOf = (line: number): CharLetter | undefined => shrunk.letters.find((letter) => letter.valid && letter.line === line);

    expect(shrunk.fontSize).toBe(35);
    expect(shrunk.parsedString).toEqual(['ab cd ', 'ef gh']);
    // the second line is a line of the shrunk text below the first
    expect(firstOf(1)!.y - firstOf(0)!.y).toBe(-35);
});

test('a label that shrinks its text ends at the largest size at which the text fits', () => {
    // the box of the node, and the line height of a label at the size of its style
    const [WIDTH, HEIGHT, LINE_HEIGHT] = [120, 60, 40];
    // the text laid out at a size, as a label that does not shrink lays it out
    const fixed = (text: string, size: number, options: CharLayoutOptions): CharLayout =>
        layoutChar(text, { ...options, overflow: Overflow.CLAMP, fontSize: size });
    // whether the lines of that layout fit the node
    const fits = (layout: CharLayout): boolean => layout.linesWidth.every((line) => line <= WIDTH)
        && layout.parsedString.length * LINE_HEIGHT * layout.fontSize / 40 <= HEIGHT;

    for (const scale of [1, 2]) {
        atScale(scale, () => {
            for (const [, text] of CHAR_LAYOUT_TEXTS) {
                for (const wrap of [true, false]) {
                    for (const align of [HorizontalTextAlignment.LEFT, HorizontalTextAlignment.CENTER, HorizontalTextAlignment.RIGHT]) {
                        for (const spacingX of [0, 2]) {
                            const options: CharLayoutOptions = { wrap, align, spacingX };
                            const shrunk = layoutChar(text, { ...options, overflow: Overflow.SHRINK });

                            let largest = 0;
                            for (let size = 40; size > 0 && largest === 0; size--) {
                                if (fits(fixed(text, size, options))) {
                                    largest = size;
                                }
                            }

                            expect(shrunk.fontSize).toBe(largest);
                            expect(shrunk.parsedString).toEqual(fixed(text, largest, options).parsedString);
                        }
                    }
                }
            }
        });
    }
});

test('the tiles are made for the scale of the view', () => {
    // a letter is 10 wide at 40 px
    layoutChar('qrs');
    expect(tileOf('q')?.w).toBe(10);
    const made = insertedTiles();

    // the scale of the view is the one the tiles were made for: they are used again
    layoutChar('qrs');
    expect(insertedTiles()).toBe(made);
    expect(tileOf('q')?.w).toBe(10);

    // the scale changed: the tiles are made again, at the new scale, and the layout is the same
    const laidOut = atScale(2, () => layoutChar('qrs'));

    expect(insertedTiles()).toBe(made + 3);
    expect(tileOf('q')?.w).toBe(20);
    expect(laidOut.linesWidth).toEqual([30]);
    expect(laidOut.letters.map((letter: CharLetter) => letter.x)).toEqual([0, 10, 20]);
});

test('the tiles are not made again while the scale of the view is the same, whatever the size of the font', () => {
    // A letter of a font is drawn on a canvas scaled by the view, up to 100 px: at a scale of 2 the canvas of a
    // font of 80 is scaled by 1.25 and the one of a font of 40 by 2. The scale of the view is what decides.
    atScale(2, () => {
        layoutChar('xy', { fontSize: 80 });
        layoutChar('zw');
        const made = insertedTiles();

        layoutChar('xy', { fontSize: 80 });
        layoutChar('zw');

        expect(insertedTiles()).toBe(made);
        expect(tileOf('x')?.w).toBe(25);
        expect(tileOf('z')?.w).toBe(20);
    });
});

test('the labels of the scene in cache mode CHAR are laid out again when the scale of the view changes', () => {
    const scene = new Scene('scale');
    director.runSceneImmediate(scene);
    const holder = new Node('holder');
    scene.addChild(holder);
    const inAtlas = holder.addComponent(Label);
    inAtlas.cacheMode = Label.CacheMode.CHAR;
    inAtlas.string = 'ab';
    const inCanvas = new Node('canvas').addComponent(Label);
    scene.addChild(inCanvas.node);
    inCanvas.string = 'ab';
    const layOutAgain = jest.spyOn(inAtlas, 'markForUpdateRenderData');
    const layOutCanvasAgain = jest.spyOn(inCanvas, 'markForUpdateRenderData');

    // the scale of the view is the one the tiles were made for
    layoutChar('vw');
    expect(layOutAgain).not.toHaveBeenCalled();

    // the scale changed: the labels that hold tiles of the atlas are laid out again, and only they
    atScale(2, () => layoutChar('xy'));
    expect(layOutAgain).toHaveBeenCalledTimes(1);
    expect(layOutCanvasAgain).not.toHaveBeenCalled();
});
