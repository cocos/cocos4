import * as bidi from '../../cocos/2d/utils/text-bidi';
import * as bidiEmpty from '../../cocos/2d/utils/text-bidi-empty';
import * as characters from '../../cocos/2d/utils/text-characters';
import * as charactersEmpty from '../../cocos/2d/utils/text-characters-empty';
import * as direction from '../../cocos/2d/utils/text-direction';
import * as directionEmpty from '../../cocos/2d/utils/text-direction-empty';
import * as joining from '../../cocos/2d/utils/text-joining';
import * as joiningEmpty from '../../cocos/2d/utils/text-joining-empty';
import * as layout from '../../cocos/2d/assembler/label/text-layout-rtl';
import * as layoutEmpty from '../../cocos/2d/assembler/label/text-layout-rtl-empty';
import * as richText from '../../cocos/2d/components/rich-text-rtl';
import * as richTextEmpty from '../../cocos/2d/components/rich-text-rtl-empty';
import { isEnglishWordPartAtFirst } from '../../cocos/2d/utils/text-utils';

// A build in which the rtl-text feature is left out puts a `text-*-empty.ts` file in the place of each module of the
// feature (`cc.config.json`). Nothing else looks at the types of those files: `tsc` does not, as they are not among
// the files it checks. So they are put to the proof here. They export the names of their modules with the same
// signatures, and they answer what a text needs that reads left to right and is drawn letter by letter.
// What a label comes to with them is examined in `label-rtl-off.test.ts`.

// Whether `module` can take the place of a module of the type `M`: where a signature is not the same, this does not compile
function inPlaceOf<M> (module: M): M {
    return module;
}

test('stand in for the modules of the feature: the same names, with the same signatures', () => {
    for (const [real, empty] of [
        [characters, charactersEmpty], [bidi, bidiEmpty], [direction, directionEmpty], [joining, joiningEmpty],
        [layout, layoutEmpty],
        [richText, richTextEmpty],
    ] as const) {
        expect(Object.keys(empty).sort()).toEqual(Object.keys(real).sort());
    }
    expect(inPlaceOf<typeof characters>(charactersEmpty)).toBe(charactersEmpty);
    expect(inPlaceOf<typeof bidi>(bidiEmpty)).toBe(bidiEmpty);
    expect(inPlaceOf<typeof direction>(directionEmpty)).toBe(directionEmpty);
    expect(inPlaceOf<typeof joining>(joiningEmpty)).toBe(joiningEmpty);
    expect(inPlaceOf<typeof layout>(layoutEmpty)).toBe(layoutEmpty);
    expect(inPlaceOf<typeof richText>(richTextEmpty)).toBe(richTextEmpty);
});

// A word is what the engine took for one before its line breaking went by Unicode. Its rule is still in
// `text-utils.ts`, for the English word at the start of a token.
test('take a word to be what the engine took for one before, and a character to be its own code point', () => {
    const others: [number, boolean, boolean][] = [];
    const otherCodePoints: [string, number][] = [];
    for (let codePoint = 0; codePoint <= 0x10FFFF; codePoint++) {
        if (codePoint >= 0xD800 && codePoint <= 0xDFFF) {
            continue;
        }
        const character = String.fromCodePoint(codePoint);
        const word = isEnglishWordPartAtFirst(character);
        if (charactersEmpty.isWordChar(codePoint) !== word || charactersEmpty.isStrongLtrChar(codePoint) !== word
            || charactersEmpty.getBidiClass(codePoint) !== (word ? 'L' : '')) {
            others.push([codePoint, charactersEmpty.isWordChar(codePoint), word]);
        }
        if (charactersEmpty.getCodePointAt(character, 0) !== characters.getCodePointAt(character, 0)) {
            otherCodePoints.push([character, codePoint]);
        }
    }
    expect(others).toEqual([]);
    expect(otherCodePoints).toEqual([]);
    // the two units of a pair are one character, as in the module this stands in for
    for (const text of ['a\u{1F600}b', '\uD83C', '\uDC00', '']) {
        expect(Array.from({ length: text.length + 1 }, (_, index) => charactersEmpty.getCodePointAt(text, index)))
            .toEqual(Array.from({ length: text.length + 1 }, (_, index) => characters.getCodePointAt(text, index)));
    }
});

test('know of no character that reads right to left, joins another, or has a mirrored form', () => {
    const others: number[] = [];
    for (let codePoint = 0; codePoint <= 0x10FFFF; codePoint++) {
        if (charactersEmpty.isStrongRtlChar(codePoint) || charactersEmpty.isContextualWordChar(codePoint)
            || charactersEmpty.isOpeningBracket(codePoint) || charactersEmpty.getJoiningType(codePoint) !== 'U'
            || charactersEmpty.getMirroredCodePoint(codePoint) !== codePoint
            || [0, 1, 2, 3].some((form: number): boolean => charactersEmpty.getPresentationForm(codePoint, form) !== codePoint)) {
            others.push(codePoint);
        }
    }
    expect(others).toEqual([]);
    // every text reads left to right, a text that reads right to left among them
    expect(charactersEmpty.getFirstStrongDirection('مرحبا 123 (hello)')).toBe('ltr');
    expect(charactersEmpty.getFirstStrongDirection('')).toBe('ltr');
});

test('give every line the order its units are given in', () => {
    const units = ['Hello', ' ', 'مرحبا', '(', '1', ')', '\u{1F600}', ''];
    expect(bidiEmpty.hasRightToLeftUnit(units)).toBe(false);
    for (const isRtl of [false, true]) {
        const levels = bidiEmpty.resolveBidiLevels(units, isRtl);
        expect(levels).toEqual(units.map(() => 0));
        expect(bidiEmpty.getVisualOrder(levels)).toEqual(units.map((_, index) => index));
    }
    expect(units.map((unit) => bidiEmpty.getMirroredUnit(unit))).toEqual(units);
    // the class of a unit: a left-to-right one for every unit of a character, none for no character
    expect(bidiEmpty.getUnitBidiClass('')).toBe('');
    expect(new Set(units.slice(0, -1).map((unit: string): string => bidiEmpty.getUnitBidiClass(unit)))).toEqual(new Set(['L']));
});

test('draw every unit of a bitmap font with the tile of its own text', () => {
    const units = ['Hello', '\u{628}', '\u{FE91}', '\u{1F600}', ''].map((text) => ({ text }));
    for (let index = 0; index < units.length; index++) {
        // whatever the font has a tile for, and whatever else is on the line
        for (const hasGlyph of [(): boolean => true, (): boolean => false]) {
            expect(joiningEmpty.getBitmapGlyph(units, index, 0, units.length, hasGlyph)).toBe(units[index].text);
        }
    }
});
