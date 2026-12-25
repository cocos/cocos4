import { HorizontalTextAlignment, Label, Overflow, TextDirection } from "../../cocos/2d/components";
import { UITransform } from "../../cocos/2d";
import { CanvasPool } from "../../cocos/2d/assembler/label/font-utils";
import { splitTextUnits } from "../../cocos/2d/assembler/label/text-layout-rtl";
import { Node } from "../../exports/base";
import { CharLayout, CharLetter, installCharLayoutEnv, layoutChar, measureText, setAtlasFullFor } from "./char-layout-harness";

// Layout of text that reads right to left in cache mode CHAR: the words are cached as tiles, and laid out in the
// order they are read in.

// Words of the letters at the start of the Arabic block, which join their neighbours when drawn: three letters of
// 6 each, in the font of the environment.
const W1 = '\u0628\u0629\u062A';
const W2 = '\u062C\u062D\u062E';
const W3 = '\u062F\u0630\u0631';
// a combining mark
const MARK = '\u064B';
// Hebrew letters, which do not join
const H1 = '\u05D0';
const H2 = '\u05D1';

beforeAll(installCharLayoutEnv);

// The letters drawn on a line, from the left to the right: the character of the unit and the tile it is drawn
// with, at its position.
function drawn (layout: CharLayout, line = 0): [string, string, number][] {
    return layout.letters
        .filter((letter) => letter.valid && letter.line === line)
        .sort((a: CharLetter, b: CharLetter) => a.x - b.x)
        .map((letter) => [letter.char, letter.tile, letter.x]);
}

// The tiles drawn on a line, from the left to the right.
function tiles (layout: CharLayout, line = 0): string[] {
    return drawn(layout, line).map((letter) => letter[1]);
}

test('the letters of a word of a joining script are one letter, drawn with one tile', () => {
    const layout = layoutChar(W1);

    expect(drawn(layout)).toEqual([[W1, W1, 0]]);
    expect(layout.letters.length).toBe(3);
    expect(layout.linesWidth).toEqual([18]);
    expect(layout.size).toEqual([18, 40]);
});

test('a line that reads right to left is laid out from its right, in the order it is read in', () => {
    const layout = layoutChar(`${W1} ${W2}`);

    expect(layout.lineIsRtl).toEqual([true]);
    expect(drawn(layout)).toEqual([[W2, W2, 0], [' ', ' ', 18], [W1, W1, 23]]);
    expect(layout.linesWidth).toEqual([41]);
    expect(layout.parsedString).toEqual([`${W1} ${W2}`]);
});

test('a run that reads left to right keeps its order inside a line that reads right to left', () => {
    // a word, and a run of letters with the number that follows it: the number belongs to the run
    const layout = layoutChar(`${W1} abc 123`);

    expect(drawn(layout)).toEqual([
        ['a', 'a', 0], ['b', 'b', 10], ['c', 'c', 20],
        [' ', ' ', 30],
        ['1', '1', 35], ['2', '2', 43], ['3', '3', 51],
        [' ', ' ', 59],
        [W1, W1, 64],
    ]);
    expect(layout.linesWidth).toEqual([82]);
});

test('the direction of a line is the direction of the label, or comes from its first strong character', () => {
    // a line that reads left to right, with a run that does not: the run is laid out from its right
    const latinFirst = layoutChar(`abc ${W1}`);

    expect(latinFirst.lineIsRtl).toEqual([false]);
    expect(tiles(latinFirst)).toEqual(['a', 'b', 'c', ' ', W1]);

    // numbers do not decide
    expect(layoutChar(`123 ${W1}`).lineIsRtl).toEqual([true]);
    expect(tiles(layoutChar(`123 ${W1}`))).toEqual([W1, ' ', '1', '2', '3']);

    // the direction of the label wins
    expect(tiles(layoutChar(`${W1} abc`, { direction: TextDirection.LTR }))).toEqual([W1, ' ', 'a', 'b', 'c']);
    expect(layoutChar(`${W1} abc`, { direction: TextDirection.LTR }).lineIsRtl).toEqual([false]);
    expect(layoutChar(`abc ${W1}`, { direction: TextDirection.RTL }).lineIsRtl).toEqual([true]);
    expect(tiles(layoutChar(`abc ${W1}`, { direction: TextDirection.RTL }))).toEqual([W1, ' ', 'a', 'b', 'c']);

    // line by line
    expect(layoutChar(`abc\n${W1}\n123\n${W2}`).lineIsRtl).toEqual([false, true, false, true]);
});

test('a bracket of a line that reads right to left is drawn mirrored', () => {
    const aroundWord = layoutChar(`(${W1})`);

    expect(drawn(aroundWord)).toEqual([[')', '(', 0], [W1, W1, 6], ['(', ')', 24]]);

    // a pair around a run that reads left to left stays around it
    expect(drawn(layoutChar(`${W1} (ab)`))).toEqual([
        [')', '(', 0], ['a', 'a', 6], ['b', 'b', 16], ['(', ')', 26], [' ', ' ', 32], [W1, W1, 37],
    ]);
});

test('the alignment of a line that reads right to left', () => {
    // the width of the node less the width of the line
    const offsets: [HorizontalTextAlignment, number][] = [
        [HorizontalTextAlignment.LEFT, 0], [HorizontalTextAlignment.CENTER, 29.5], [HorizontalTextAlignment.RIGHT, 59],
    ];
    for (const [align, offset] of offsets) {
        const layout = layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, wrap: false, align, width: 100 });

        expect(layout.linesWidth).toEqual([41]);
        expect(layout.linesOffsetX).toEqual([offset]);
        expect(layout.size).toEqual([100, 60]);
        // the first word, which is the one on the right, ends where the line does
        expect(drawn(layout)[2][2] + offset + 18).toBe(41 + offset);
    }
});

test('a line that is wider than the node keeps its beginning', () => {
    // the beginning of a line that reads right to left is on the right: with the alignment to the left, the line
    // ends at the right edge of the node, and what does not fit is its end.
    const layout = layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, wrap: false, width: 20 });

    expect(layout.linesWidth).toEqual([41]);
    expect(layout.linesOffsetX).toEqual([-21]);
    // the first word lies inside the node, from 2 to 20
    expect(drawn(layout)[2][2] - 21).toBe(2);
    // the last word lies outside, on the left
    expect(drawn(layout)[0][2] - 21 + 18).toBeLessThan(0);

    // a line that reads left to right keeps its beginning at the left edge, as before
    const latin = layoutChar('abcdefgh', { overflow: Overflow.CLAMP, wrap: false, width: 20 });

    expect(latin.linesOffsetX).toEqual([0]);

    // the other alignments are the same for both directions
    for (const [align, offset] of [[HorizontalTextAlignment.CENTER, -10.5], [HorizontalTextAlignment.RIGHT, -21]] as [HorizontalTextAlignment, number][]) {
        expect(layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, wrap: false, align, width: 20 }).linesOffsetX).toEqual([offset]);
    }
});

test('every line of wrapped text reads from the right', () => {
    const layout = layoutChar(`${W1} ${W2} ${W3}`, { overflow: Overflow.CLAMP, width: 30 });

    expect(layout.lineIsRtl).toEqual([true, true, true]);
    expect(layout.linesWidth).toEqual([18, 18, 18]);
    // the space that ends a line stays with the line, where the line ends
    expect(drawn(layout, 0)).toEqual([[W1, W1, 0], [' ', ' ', 0]]);
    expect(drawn(layout, 1)).toEqual([[W2, W2, 0], [' ', ' ', 0]]);
    expect(drawn(layout, 2)).toEqual([[W3, W3, 0]]);
    // the node keeps its size: the lines beyond its height are cut off
    expect(layout.size).toEqual([30, 60]);
});

test('the spaces that end a line made by wrapping take no room', () => {
    // A line that reads right to left ends on its left. The space stays at the left edge, and the line starts
    // there, as the same line does in the canvas mode.
    const left = layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, width: 20 });

    expect(left.linesWidth).toEqual([18, 18]);
    expect(left.linesOffsetX).toEqual([0, 0]);
    expect(drawn(left, 0)).toEqual([[W1, W1, 0], [' ', ' ', 0]]);

    // so the other alignments place the line by what is read in it
    expect(layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, width: 26, align: HorizontalTextAlignment.CENTER }).linesOffsetX)
        .toEqual([4, 4]);
    expect(layoutChar(`${W1} ${W2}`, { overflow: Overflow.CLAMP, width: 26, align: HorizontalTextAlignment.RIGHT }).linesOffsetX)
        .toEqual([8, 8]);

    // A line that reads left to right keeps its positions; its width is what is read in it as well
    const latin = layoutChar('ab cd', { overflow: Overflow.CLAMP, width: 22 });

    expect(latin.linesWidth).toEqual([20, 20]);
    expect(drawn(latin, 0)).toEqual([['a', 'a', 0], ['b', 'b', 10], [' ', ' ', 20]]);
    expect(layoutChar('ab cd', { overflow: Overflow.CLAMP, width: 30, align: HorizontalTextAlignment.CENTER }).linesOffsetX)
        .toEqual([5, 5]);

    // A line made of spaces only has no width
    expect(layoutChar('   ab', { overflow: Overflow.CLAMP, width: 20 }).linesWidth).toEqual([0, 20]);

    // The spaces before a line break of the text, and the ones at the end of the text, are part of their lines
    const broken = layoutChar('ab \ncd ', { width: 100 });

    expect(broken.parsedString).toEqual(['ab ', 'cd ']);
    expect(broken.linesWidth).toEqual([25, 25]);
    expect(broken.size).toEqual([25, 80]);

    // the string of each line keeps the space
    expect(left.parsedString).toEqual([`${W1} `, W2]);
});

test('the explicit direction controls of a left-to-right line order its letters', () => {
    // The right-to-left override makes "bc" read from the right: the line draws A, c, b, as the bidi algorithm does.
    const layout = layoutChar('A\u202Ebc\u202C');

    const visible = layout.letters
        .filter((letter) => letter.valid && ['A', 'b', 'c'].includes(letter.char))
        .sort((a, b) => a.x - b.x)
        .map((letter) => letter.char);
    expect(visible).toEqual(['A', 'c', 'b']);
});

test('a word wider than the letter atlas is kept to tiles that fit in it', () => {
    // 180 letters of 6 each are 1080 wide, wider than the 1024-wide atlas: the word is cut into pieces whose tiles
    // fit in the atlas, and none is laid out as one tile wider than it.
    const word = 'ب'.repeat(180);
    const layout = layoutChar(word, { overflow: Overflow.NONE, wrap: false });

    const tiles = layout.letters.filter((letter) => letter.valid).map((letter) => letter.tile);
    expect(tiles.length).toBeGreaterThan(1);
    for (const tile of tiles) {
        expect(measureText(tile) + 2).toBeLessThanOrEqual(1024);
    }
});

test('a word wider than the node in CLAMP is clipped to the node, not dropped', () => {
    // Six letters, 36 wide, in a node of 15 and of 25 with the alignment to the left of a right-to-left line.
    const word = 'ب'.repeat(6);
    for (const width of [15, 25]) {
        const node = new Node('label');
        const transform = node.addComponent(UITransform);
        const label = node.addComponent(Label);
        label.string = '';
        label.cacheMode = Label.CacheMode.CHAR;
        label.overflow = Overflow.CLAMP;
        label.enableWrapText = false;
        label.horizontalAlign = HorizontalTextAlignment.LEFT;
        label.fontSize = 40;
        label.string = word;
        transform.setContentSize(width, 60);
        label.updateRenderData(true);

        const data = label.renderData!.data;
        expect(label.renderData!.vertexCount).toBe(4);
        // the vertices of the quad stay inside the node: its width, around the anchor in the middle
        expect(data[0].x).toBeCloseTo(-width / 2, 5);
        expect(data[1].x).toBeCloseTo(width / 2, 5);
        // the sampled part of the tile is the visible part of the word, 15 or 25 of its 36
        const u0 = data[0].u;
        const u1 = data[1].u;
        expect(u1 - u0).toBeCloseTo(width / 1024, 5);
    }
});

test('a word wider than a line is cut into the longest parts that fit a line', () => {
    // six letters, 36 wide, in a line of 25: four letters, then two
    const six = W3 + W2;
    const cut = layoutChar(six, { overflow: Overflow.CLAMP, width: 25 });

    expect(layoutLetters(cut)).toEqual([[six.slice(0, 4), 0], [six.slice(4), 1]]);
    expect(cut.linesWidth).toEqual([24, 12]);
    expect(cut.lineIsRtl).toEqual([true, true]);

    // a combining mark stays on the letter it belongs to
    const withMark = `\u0633\u0634${MARK}`;
    const kept = layoutChar(withMark, { overflow: Overflow.CLAMP, width: 8 });

    expect(layoutLetters(kept)).toEqual([['\u0633', 0], [`\u0634${MARK}`, 1]]);
    expect(kept.linesWidth).toEqual([6, 10]);
});

// Whether a word fits in a line is measured before its tile is drawn, on a canvas taken from a pool that another
// label may have left with its own font. The words of these two tests are ones no other test lays out: a width
// once measured is remembered.

test('a word of a wrapped label is measured with the font of the label, whatever the canvas at hand held', () => {
    const U3 = '\u0645\u0646\u0647';
    const U4 = '\u0648\u0649\u064A';
    const layout = layoutChar(`${U3} ${U4} ${W3}`, { overflow: Overflow.CLAMP, width: 60, beforeUpdate: leaveStaleFontInPool });

    // the first line is "منه وىي ", read from the right: the two spaces are the one between the words and the one
    // that ends the line, which takes no room
    expect(tiles(layout, 0)).toEqual([U4, ' ', ' ', U3]);
    expect(drawn(layout, 0).map((letter) => letter[2])).toEqual([0, 0, 18, 23]);
    expect(layout.linesWidth).toEqual([41, 18]);
    expect(tiles(layout, 1)).toEqual([W3]);
});

test('the part of a word that fits a line is measured with the font of the label as well', () => {
    // six letters, 36 wide, in a line of 25: four letters, then two
    const six = '\u0635\u0636\u0637\u0638\u0635\u0636';
    const cut = layoutChar(six, { overflow: Overflow.CLAMP, width: 25, beforeUpdate: leaveStaleFontInPool });

    expect(layoutLetters(cut)).toEqual([[six.slice(0, 4), 0], [six.slice(4), 1]]);
    expect(cut.linesWidth).toEqual([24, 12]);
});

// Puts back into the pool of canvases a canvas set to the font of another label
function leaveStaleFontInPool (): void {
    const pool = CanvasPool.getInstance();
    const stale = pool.get();
    if (stale.context) {
        stale.context.font = '99px sans-serif';
    }
    pool.put(stale);
}

test('the string of every line keeps its first word', () => {
    // a word is one letter for several symbols: the first word of a line is one letter of that line
    const layout = layoutChar(`${W1} ${W2} ${W3}`, { overflow: Overflow.CLAMP, width: 30 });

    expect(layout.parsedString).toEqual([`${W1} `, `${W2} `, W3]);
    expect(layout.parsedString.join('')).toBe(`${W1} ${W2} ${W3}`);

    // a line without a letter stays in as an empty line, and a mark stays with its word
    expect(layoutChar(`${W1}\n\n${W2}${MARK}`).parsedString).toEqual([W1, '', `${W2}${MARK}`]);
});

test('letter spacing is added between the letters of the layout, not inside a word', () => {
    const layout = layoutChar(`${W1} ${W2}`, { spacingX: 2 });

    expect(drawn(layout)).toEqual([[W2, W2, 0], [' ', ' ', 20], [W1, W1, 27]]);
    expect(layout.linesWidth).toEqual([45]);
});

test('when the atlas has no room for a word, its letters are laid out one by one', () => {
    // The atlas is shared by every label, and keeps what it holds: the words are ones no test laid out before.
    const U1 = '\u0639\u063A\u0641';
    const U2 = '\u0642\u0643\u0644';
    try {
        setAtlasFullFor((text) => text.length > 1);
        const layout = layoutChar(`${U1} ${U2}`);

        expect(tiles(layout)).toEqual([U2[2], U2[1], U2[0], ' ', U1[2], U1[1], U1[0]]);
        expect(layout.linesWidth).toEqual([41]);
        expect(layout.letters.filter((letter) => letter.valid).length).toBe(7);
    } finally {
        setAtlasFullFor(null);
    }

    // they are whole letters again once there is room
    expect(tiles(layoutChar(`${U1} ${U2}`))).toEqual([U2, ' ', U1]);
});

test('letters that do not join are laid out one by one, from the right', () => {
    const layout = layoutChar(`${H1}${H2} 12`);

    expect(layout.lineIsRtl).toEqual([true]);
    expect(drawn(layout)).toEqual([['1', '1', 0], ['2', '2', 8], [' ', ' ', 16], [H2, H2, 21], [H1, H1, 27]]);
});

test('a label that shrinks its text keeps the order of the line', () => {
    const layout = layoutChar(`${W1} abc 123`, { overflow: Overflow.SHRINK, wrap: false, width: 30, height: 20 });

    expect(layout.fontSize).toBe(14);
    expect(layout.linesWidth).toEqual([28.7]);
    expect(tiles(layout)).toEqual(['a', 'b', 'c', ' ', '1', '2', '3', ' ', W1]);
    // the first word, on the right, ends where the line does
    const first = drawn(layout)[8];

    expect(first[2] + 18 * 0.35).toBeCloseTo(28.7, 5);
});

test('a label that resizes its height wraps the lines, each reading from the right', () => {
    const layout = layoutChar(`${W1} ${W2} ${W3}`, { overflow: Overflow.RESIZE_HEIGHT, width: 30 });

    expect(layout.size).toEqual([30, 120]);
    expect(layout.linesWidth).toEqual([18, 18, 18]);
    expect(tiles(layout, 0)).toEqual([W1, ' ']);
    expect(tiles(layout, 2)).toEqual([W3]);
});

test('a bitmap font keeps a letter for each symbol', () => {
    const units = splitTextUnits(`${W1} a`, { fntConfig: {}, bmfontScale: 1 } as any, { wrapping: false, maxLineWidth: 0 } as any);

    expect(units.texts).toEqual([W1[0], W1[1], W1[2], ' ', 'a']);
});

// The tile and the line of every letter drawn, in the order of the text
function layoutLetters (layout: CharLayout): [string, number][] {
    return layout.letters.filter((letter) => letter.valid).map((letter) => [letter.tile, letter.line]);
}
