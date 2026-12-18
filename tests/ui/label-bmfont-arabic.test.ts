import { Overflow, TextDirection } from '../../cocos/2d/components';
import { getJoiningType, getPresentationForm } from '../../cocos/2d/utils/text-characters';
import { getBitmapGlyph } from '../../cocos/2d/utils/text-joining';
import {
    BitmapGlyph, fontOfOracle, glyphsOfLine, hangingSpaces, installBitmapLayoutEnv, LayoutOracle, layoutBitmap,
    lineGlyphsOfSystem, makeBitmapFont, penOf, placedTiles, readLayoutOracle, readLinesOracle, tileScale,
    withoutEndingSpaces, wrappedLayouts, wrappedStrings,
} from './bmfont-layout-harness';

// A bitmap font does not shape its text: the engine gives a letter of the Arabic block the presentation form
// its neighbours call for, and lays the letters of a line out in the order they are read in. The system draws
// the same strings with the font the fixture was measured with (Arial), and the oracle wrote its glyphs down:
// the tiles of the layout have to be the glyphs the system draws, in the same order and at the same places.

// "\u0628" is a letter that joins on both sides, the others are spelled out where they are used
const BEH = '\u0628';
const LAM = '\u0644';
const ALEF = '\u0627';
const FEH = '\u0641';

function glyphsOf (text: string): string[] {
    const units = Array.from(text).map((character) => ({ text: character }));

    return units.map((_, index) => getBitmapGlyph(units, index, 0, units.length, () => true));
}

function formsOf (letter: string, isolated: number, final: number, initial: number, medial: number): number[] {
    return [isolated, final, initial, medial].map((codePoint) => getPresentationForm(letter.codePointAt(0)!, codePoint));
}

function characters (codePoints: number[]): string[] {
    return codePoints.map((codePoint) => String.fromCodePoint(codePoint));
}

describe('Bitmap font, the forms of the letters of the Arabic block', () => {
    test('a letter takes the form its neighbours call for', () => {
        const [isolated, final, initial, medial] = formsOf(BEH, 0, 1, 2, 3);
        expect(glyphsOf('')).toEqual([]);
        expect(glyphsOf(BEH)).toEqual([String.fromCodePoint(isolated)]);
        expect(glyphsOf(BEH + BEH)).toEqual([String.fromCodePoint(initial), String.fromCodePoint(final)]);
        expect(glyphsOf(BEH + BEH + BEH)).toEqual([
            String.fromCodePoint(initial), String.fromCodePoint(medial), String.fromCodePoint(final),
        ]);
        // a letter that only joins the letter before it has no initial and no medial form
        const [alefIsolated, alefFinal, alefInitial, alefMedial] = formsOf(ALEF, 0, 1, 2, 3);
        expect(alefInitial).toBe(0);
        expect(alefMedial).toBe(0);
        expect(glyphsOf(BEH + ALEF)).toEqual([String.fromCodePoint(initial), String.fromCodePoint(alefFinal)]);
        // and a letter after it does not join it
        expect(glyphsOf(ALEF + BEH)).toEqual([String.fromCodePoint(alefIsolated), String.fromCodePoint(isolated)]);
    });

    test('a mark, a joiner and a tatweel are passed over, the others stop the joining', () => {
        const [isolated, final, initial, medial] = formsOf(BEH, 0, 1, 2, 3);
        const [fehIsolated, fehFinal, fehInitial, fehMedial] = formsOf(FEH, 0, 1, 2, 3);
        void fehIsolated;
        const fatha = '\u064E';
        // the mark on the first letter does not keep the letters from joining
        expect(glyphsOf(BEH + fatha + BEH)).toEqual([String.fromCodePoint(initial), fatha, String.fromCodePoint(final)]);
        // the zero width joiner makes both sides join it
        expect(glyphsOf(BEH + '\u200D')).toEqual([String.fromCodePoint(initial), '\u200D']);
        expect(glyphsOf('\u200D' + BEH)).toEqual(['\u200D', String.fromCodePoint(final)]);
        // the zero width non-joiner stops the joining
        expect(glyphsOf(BEH + '\u200C' + BEH)).toEqual([String.fromCodePoint(isolated), '\u200C', String.fromCodePoint(isolated)]);
        // the tatweel joins and is drawn
        const tatweel = '\u0640';
        expect(glyphsOf(BEH + tatweel + BEH)).toEqual([String.fromCodePoint(initial), tatweel, String.fromCodePoint(final)]);
        // a letter of another script, a digit and a space stop the joining
        for (const other of ['A', '1', ' ', '.', '!']) {
            expect(glyphsOf(BEH + other + BEH)).toEqual([String.fromCodePoint(isolated), other, String.fromCodePoint(isolated)]);
        }
        // four letters around a letter that joins only the letter before it
        // the alef joins the letter before it, and the letter after it does not join the alef
        expect(glyphsOf(FEH + BEH + ALEF + FEH)).toEqual(characters([fehInitial, medial, getPresentationForm(ALEF.codePointAt(0)!, 1), fehIsolated]));
        expect(glyphsOf(FEH + FEH + BEH + ALEF)).toEqual(characters([fehInitial, fehMedial, medial, getPresentationForm(ALEF.codePointAt(0)!, 1)]));
    });

    test('a lam with an alef after it is their ligature', () => {
        // the ligature of the lam and the alef, isolated and final
        expect(glyphsOf(LAM + ALEF)).toEqual(['\uFEFB', '']);
        expect(glyphsOf(BEH + LAM + ALEF)).toEqual([String.fromCodePoint(getPresentationForm(BEH.codePointAt(0)!, 2)), '\uFEFC', '']);
        // the letter after the alef does not join it: an alef joins no letter after it
        expect(glyphsOf(BEH + LAM + ALEF + BEH)).toEqual([
            String.fromCodePoint(getPresentationForm(BEH.codePointAt(0)!, 2)), '\uFEFC', '',
            String.fromCodePoint(getPresentationForm(BEH.codePointAt(0)!, 0)),
        ]);
        // the alef with a madda and with a hamza
        expect(glyphsOf(LAM + '\u0622')).toEqual(['\uFEF5', '']);
        expect(glyphsOf(BEH + LAM + '\u0623')).toEqual(['\uFE91', '\uFEF8', '']);
        expect(glyphsOf(LAM + '\u0625' + BEH)).toEqual(['\uFEF9', '', '\uFE8F']);
        // a mark on the lam does not keep them apart
        expect(glyphsOf(LAM + '\u064E' + ALEF)).toEqual(['\uFEFB', '\u064E', '']);
        // another letter after the lam is no alef
        expect(glyphsOf(LAM + BEH)).toEqual(['\uFEDF', '\uFE90']);
    });

    test('the word "allah" is their ligature where it stands alone', () => {
        const HAH = '\u0647';
        const JEEM = '\u062C';
        const SHADDA = '\u0651';
        const ALLAH = '\uFDF2';
        const word = ALEF + LAM + LAM + HAH;
        const [alefIsolated, alefFinal] = formsOf(ALEF, 0, 1, 0, 0);
        const [, hahFinal, , hahMedial] = formsOf(HAH, 0, 1, 2, 3);
        const [, , lamInitial, lamMedial] = formsOf(LAM, 0, 0, 2, 3);
        // no letter joins the word
        expect(glyphsOf(word)).toEqual([ALLAH, '', '', '']);
        expect(glyphsOf(' ' + word + '!')).toEqual([' ', ALLAH, '', '', '', '!']);
        // a letter that joins the hah after it keeps the word from being their ligature
        expect(glyphsOf(word + JEEM)).toEqual(characters([alefIsolated, lamInitial, lamMedial, hahMedial, getPresentationForm(JEEM.codePointAt(0)!, 1)]));
        // and a letter the alef joins
        expect(glyphsOf(BEH + word)).toEqual(characters([getPresentationForm(BEH.codePointAt(0)!, 2), alefFinal, lamInitial, lamMedial, hahFinal]));
        // a mark on a lam does not
        expect(glyphsOf(ALEF + LAM + SHADDA + LAM + HAH)).toEqual([ALLAH, '', SHADDA, '', '']);
        // the line ends before the hah: the word is not whole, and the letters take their forms, the last one
        // its final form
        const units = Array.from(word).map((character) => ({ text: character }));
        const [, lamFinal] = formsOf(LAM, 0, 1, 0, 0);
        const cut = units.map((_, index) => getBitmapGlyph(units, index, 0, 3, () => true));
        expect(cut.slice(0, 3)).toEqual(characters([alefIsolated, lamInitial, lamFinal]));
        // no tile for the ligature: the four letters are drawn with their forms
        const without = units.map((_, index) => getBitmapGlyph(units, index, 0, units.length, (text) => text !== ALLAH));
        expect(without).toEqual(characters([alefIsolated, lamInitial, lamMedial, hahFinal]));
    });

    test('only the letters of the line take part, and the one that ends it takes its final form', () => {
        const [isolated, final, initial, medial] = formsOf(BEH, 0, 1, 2, 3);
        const units = Array.from(BEH + BEH + BEH).map((character) => ({ text: character }));
        const form = (index: number, from: number, to: number): string => getBitmapGlyph(units, index, from, to, () => true);
        expect(form(1, 0, 3)).toBe(String.fromCodePoint(medial));
        // the line starts at the letter: nothing joins it from the right
        expect(form(1, 1, 3)).toBe(String.fromCodePoint(initial));
        // the line ends at the letter: nothing joins it from the left
        expect(form(1, 0, 2)).toBe(String.fromCodePoint(final));
        expect(form(1, 1, 2)).toBe(String.fromCodePoint(isolated));
        // the lam of a ligature that ends a line: the alef is not on it
        const ligature = Array.from(LAM + ALEF).map((character) => ({ text: character }));
        expect(getBitmapGlyph(ligature, 0, 0, 1, () => true)).toBe(String.fromCodePoint(getPresentationForm(LAM.codePointAt(0)!, 0)));
    });

    test('a form the font has no tile for is left to the letter itself', () => {
        const [isolated, final, initial, medial] = formsOf(BEH, 0, 1, 2, 3);
        const units = Array.from(BEH + BEH + BEH).map((character) => ({ text: character }));
        // no initial form: the first letter is drawn as it is, the others take theirs
        const without = (missing: number): string[] => units.map((_, index) => getBitmapGlyph(
            units, index, 0, units.length, (text) => text.codePointAt(0) !== missing,
        ));
        expect(without(initial)).toEqual([BEH, String.fromCodePoint(medial), String.fromCodePoint(final)]);
        expect(without(medial)).toEqual([String.fromCodePoint(initial), BEH, String.fromCodePoint(final)]);
        expect(without(isolated)).toEqual([String.fromCodePoint(initial), String.fromCodePoint(medial), String.fromCodePoint(final)]);
        // no tile for the ligature: the two letters are drawn, joined
        const ligature = Array.from(BEH + LAM + ALEF).map((character) => ({ text: character }));
        const split = ligature.map((_, index) => getBitmapGlyph(ligature, index, 0, ligature.length, (text) => text !== '\uFEFC'));
        expect(split).toEqual(['\uFE91', '\uFEE0', '\uFE8E']);
    });
});

test('lines of a bitmap font label that needs RTL do not overlap when the label is smaller than its font', () => {
    installBitmapLayoutEnv();
    const glyph: BitmapGlyph = { advance: 20, box: [0, 0, 20, 30] };
    const font = makeBitmapFont({ 0x0627: glyph, 0xFE8D: glyph, 0x0061: glyph }, {}, 40, 30);
    const options = { font, fontSize: 20, lineHeight: 20, overflow: Overflow.SHRINK, width: 80, height: 40, wrap: true };
    const rtl = layoutBitmap('ا\nا', options);
    const ltr = layoutBitmap('a\na', options);

    expect(rtl.lineIsRtl).toEqual([true, true]);
    expect(ltr.lineIsRtl).toEqual([false, false]);
    const rtlLetters = rtl.letters.filter((letter) => letter.valid);
    const ltrLetters = ltr.letters.filter((letter) => letter.valid);
    expect(rtlLetters).toHaveLength(2);
    expect(ltrLetters).toHaveLength(2);
    const inkHeight = (glyph.box[3] - glyph.box[1]) * rtl.fontSize / font.fontSize;
    // RTL lines follow the size the label was shrunk to; ordinary text keeps the line height of its tiles.
    expect(rtlLetters[0].y - rtlLetters[1].y).toBeGreaterThanOrEqual(inkHeight);
    expect(rtlLetters[0].y - rtlLetters[1].y).toBeCloseTo(20);
    expect(ltrLetters[0].y - ltrLetters[1].y).toBeCloseTo(10);
});

// Whether a letter of the Arabic block has a presentation form for each of the forms it can take: a letter
// that joins on both sides has four, one that joins only the letter before it has two.
function hasEveryForm (codePoint: number): boolean {
    const joining = getJoiningType(codePoint);
    const forms = joining === 'D' ? [0, 1, 2, 3] : joining === 'R' ? [0, 1] : [];

    return forms.every((form) => getPresentationForm(codePoint, form) > 0);
}

// Whether the character at `position` of a text joins the character before it or the one after it
function joinsANeighbour (text: string, position: number): boolean {
    const characters = Array.from(text);
    const type = (index: number): string => getJoiningType(characters[index].codePointAt(0)!);
    if (type(position) !== 'D' && type(position) !== 'R') {
        return false;
    }
    let before = position - 1;
    while (before >= 0 && type(before) === 'T') { before--; }
    let after = position + 1;
    while (after < characters.length && type(after) === 'T') { after++; }

    return (before >= 0 && (type(before) === 'D' || type(before) === 'C'))
        || (type(position) === 'D' && after < characters.length && 'DRC'.includes(type(after)));
}

describe('Bitmap font, the layout against the system', () => {
    let oracle: LayoutOracle;

    // Arial and Geeza Pro: Geeza Pro gives a glyph of its own to each form of a letter, Arial the same glyph to
    // the isolated and the final form, and to the initial and the medial form
    const fonts = ['arial-40.json', 'geeza-pro-40.json'];

    test.each(fonts)('every string is drawn with the glyphs the system draws it with, in the same order and at the same places (%s)', (name) => {
        installBitmapLayoutEnv();
        oracle = readLayoutOracle(name);
        const font = fontOfOracle(oracle);
        let checked = 0;
        const withoutForm: string[] = [];
        const otherLigature: string[] = [];
        for (const { text, lines, ligatures = [] } of oracle.strings) {
            const layout = layoutBitmap(text, { font });
            // A letter of the Arabic block that joins another one and has no presentation form for the form it
            // would take is drawn as it is: the system draws it joined, which no bitmap font can.
            const unformed = layout.letters.some((letter, position) => letter.valid && letter.tile === letter.char
                && joinsANeighbour(text, position));
            if (unformed) {
                for (const [position, letter] of layout.letters.entries()) {
                    if (letter.valid && letter.tile === letter.char && joinsANeighbour(text, position)) {
                        // every letter drawn as it is has no presentation form to be drawn with
                        expect(hasEveryForm(letter.char.codePointAt(0)!) ? `${text}: ${letter.char} is drawn as it is` : '').toBe('');
                    }
                }
                withoutForm.push(text);
                continue;
            }
            let whole = true;
            for (let line = 0; line < lines.length; line++) {
                const placed = placedTiles(layout, font, line);
                // where the pen is when a letter is drawn: the advances of the tiles before it add up to it
                let pen = 0;
                for (const { letter, tile } of placed) {
                    expect({ where: `${name} ${text} (line ${line}) ${letter.char} U+${letter.char.codePointAt(0)!.toString(16)}`, pen: penOf(letter, tile, tileScale(layout, font)) })
                        .toEqual({ where: `${name} ${text} (line ${line}) ${letter.char} U+${letter.char.codePointAt(0)!.toString(16)}`, pen: expect.closeTo(pen, 3) });
                    pen += tile.xAdvance * tileScale(layout, font) + layout.spacingX;
                }
                // The system draws some letters with one glyph of the font's own, which no character stands for:
                // the letters are drawn each with its form.
                if (ligatures.includes(line)) {
                    whole = false;
                    continue;
                }
                const glyphs = glyphsOfLine(layout, font, oracle, line);
                const { isRtl, spaces } = { isRtl: layout.lineIsRtl[line], spaces: hangingSpaces(layout, line).length };
                expect({ text: `${text} (line ${line})`, glyphs }).toEqual({
                    text: `${text} (line ${line})`, glyphs: withoutEndingSpaces(lines[line], oracle.alone[0x20], isRtl, spaces),
                });
            }
            if (whole) {
                checked++;
            } else {
                otherLigature.push(text);
            }
        }
        // nearly every string is compared whole: Geeza Pro has glyphs of its own for some groups of letters, Arial
        // has none besides the ligatures that have a character
        expect(checked).toBeGreaterThan(oracle.strings.length * 0.9);
        expect(withoutForm.length).toBeGreaterThan(0);
        expect(otherLigature.length > 0).toBe(name.startsWith('geeza'));
    });

    test.each(fonts)('the reading order is kept: what a line says is what was laid out on it (%s)', (name) => {
        installBitmapLayoutEnv();
        oracle = readLayoutOracle(name);
        const font = fontOfOracle(oracle);
        for (const { text } of oracle.strings.slice(0, 200)) {
            const layout = layoutBitmap(text, { font });
            const lines: string[] = [];
            for (const letter of layout.letters) {
                if (!letter.valid) { continue; }
                lines[letter.line] = (lines[letter.line] ?? '') + letter.char;
            }
            // every character of the text that is drawn is on its line, in the order it is read in
            const drawn = Array.from(text).filter((character) => !'\n\r\t'.includes(character) && !/\p{M}/u.test(character));
            expect(lines.join('').replace(/\p{M}/gu, '')).toEqual(drawn.join(''));
        }
    });

    // The system does not cut a word where a letter no longer fits in a line, so there is nothing to compare the
    // places where a text is cut with. What is compared is what each line a layout is cut into says: the system
    // draws that line, taken on its own, with the glyphs the layout draws it with.
    test.each(fonts)('every line of a wrapped text reads as the system draws that line on its own (%s)', (name) => {
        installBitmapLayoutEnv();
        oracle = readLayoutOracle(name);
        const lines = readLinesOracle(name);
        const font = fontOfOracle(oracle);
        let drawn = 0;
        let total = 0;
        for (const { text } of wrappedStrings(oracle.strings)) {
            for (const layout of wrappedLayouts(text, font)) {
                const where = `${name} ${layout.overflow} ${layout.direction} wrap ${layout.wrap} ${layout.box[0]}px: ${text}`;
                // every character of the text that is drawn is on a line, in the order it is read in
                expect({ where, text: layout.parsedString.join('') }).toEqual({
                    where, text: Array.from(text).filter((character) => !'\n\r\t'.includes(character)).join(''),
                });
                // What a line of a text that wraps draws ends within the node, a line of one letter excepted: a
                // letter can not be made narrower. The tile of a letter may hang over the edge of the node by what
                // its ink goes past its advance, as the letter of a line of a browser does. A right-to-left line
                // that is wider than the node keeps its beginning, as the canvas mode does.
                if (layout.wrap) {
                    const scale = layout.fontSize / font.fontSize;
                    for (const [line, lineText] of layout.parsedString.entries()) {
                        // a space or a format character is drawn with no ink, whatever tile the font of the test gives it
                        const placed = placedTiles(layout, font, line).filter(({ letter }) => !/\p{Cf}|\s/u.test(letter.char));
                        if (placed.filter(({ letter }) => !/\p{M}/u.test(letter.char)).length < 2) { continue; }
                        const isTooWide = layout.lineIsRtl[line] && layout.linesWidth[line] > layout.box[0];
                        const shift = isTooWide ? layout.box[0] - layout.linesWidth[line] : 0;
                        const at = `${where} (line ${line} "${lineText}")`;
                        const outside = placed
                            .filter(({ letter, tile }) => {
                                const left = letter.x + shift;
                                const overhang = Math.max(0, tile.w - tile.xAdvance) * scale;
                                return left + tile.w * scale > layout.box[0] + overhang + 0.01
                                    || left < Math.min(0, tile.offsetX * scale) - 0.01;
                            })
                            .map(({ letter }) => letter.char);
                        expect({ where: `${at} ${JSON.stringify(layout.linesWidth[line])} scale ${scale}`, outside })
                            .toEqual({ where: `${at} ${JSON.stringify(layout.linesWidth[line])} scale ${scale}`, outside: [] });
                    }
                }

                for (const [line, lineText] of layout.parsedString.entries()) {
                    if (!lineText) { continue; }
                    total++;
                    // A letter that joins another one and has no presentation form for the form it takes is drawn
                    // as it is: the system draws it joined.
                    const unformed = Array.from(lineText).some((_, position) => joinsANeighbour(lineText, position)
                        && !hasEveryForm(lineText.codePointAt(position)!));
                    // A joiner that ends a line makes the letter before it join it, as the Unicode joining rules say.
                    // The system leaves the letter alone where the line reads left to right.
                    const danglingJoiner = /\u200D$/u.test(lineText);
                    // The line is drawn with the direction of its paragraph, which a line cut out of a word does not
                    // always start with a letter of.
                    const expected = unformed || danglingJoiner ? null
                        : lineGlyphsOfSystem(lines, lineText, layout.lineIsRtl[line] ? TextDirection.RTL : TextDirection.LTR);
                    // null: the system draws letters of the line with a glyph of the font's own, which no
                    // character stands for
                    if (expected === null) { continue; }
                    expect({ where: `${where} (line ${line} "${lineText}")`, inFixture: expected !== undefined }).toEqual({ where: `${where} (line ${line} "${lineText}")`, inFixture: true });
                    expect({ where: `${where} (line ${line} "${lineText}")`, glyphs: glyphsOfLine(layout, font, oracle, line) })
                        .toEqual({
                            where: `${where} (line ${line} "${lineText}")`,
                            glyphs: withoutEndingSpaces(expected, oracle.alone[0x20], layout.lineIsRtl[line], hangingSpaces(layout, line).length),
                        });
                    drawn++;
                }
            }
        }
        expect(total).toBeGreaterThan(3000);
        expect(drawn).toBeGreaterThan(total * 0.8);
    });
});
