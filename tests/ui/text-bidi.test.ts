import {
    getBidiClass,
    getMirroredCodePoint,
    isOpeningBracket,
    isStrongRtlChar,
} from "../../cocos/2d/utils/text-characters";
import {
    getMirroredUnit,
    getUnitBidiClass,
    getVisualOrder,
    hasRightToLeftUnit,
    resolveBidiLevels,
} from "../../cocos/2d/utils/text-bidi";

// Arabic letters, in the order of their code points: they read from the right.
const ARABIC = Array.from({ length: 6 }, (_, i) => String.fromCodePoint(0x0628 + i));
const [a1, a2, a3] = ARABIC;
// Hebrew letters
const HEBREW = Array.from({ length: 2 }, (_, i) => String.fromCodePoint(0x05D1 + i));
const [h1] = HEBREW;
// Arabic-Indic digits
const ARABIC_DIGITS = ['\u0661', '\u0662'];

// What a line comes to, its units from the left to the right, the units that read right to left mirrored
function visual (units: string[], isRtl: boolean): string[] {
    const levels = resolveBidiLevels(units, isRtl);

    return getVisualOrder(levels).map((index) => (levels[index] % 2 === 1 ? getMirroredUnit(units[index]) : units[index]));
}

// the same, for a line whose units are its characters
function line (text: string, isRtl = false): string[] {
    return visual(Array.from(text), isRtl);
}

test('the class of a unit', () => {
    expect(getUnitBidiClass(a1)).toBe('AL');
    expect(getUnitBidiClass(h1)).toBe('R');
    expect(getUnitBidiClass('a')).toBe('L');
    expect(getUnitBidiClass('5')).toBe('EN');
    expect(getUnitBidiClass('\u0665')).toBe('AN');    // an Arabic-Indic digit
    expect(getUnitBidiClass('\u06F5')).toBe('EN');    // an extended Arabic-Indic digit
    expect(getUnitBidiClass('%')).toBe('ET');
    expect(getUnitBidiClass('+')).toBe('ES');
    expect(getUnitBidiClass('-')).toBe('ES');
    expect(getUnitBidiClass('.')).toBe('CS');
    expect(getUnitBidiClass('\u00A0')).toBe('CS');
    expect(getUnitBidiClass('\u064B')).toBe('NSM');
    expect(getUnitBidiClass(' ')).toBe('WS');
    expect(getUnitBidiClass('\t')).toBe('S');
    // the units that take the direction of the units around them have no class of their own
    expect(getUnitBidiClass('(')).toBe('');
    expect(getUnitBidiClass('"')).toBe('');
    expect(getUnitBidiClass(`${a1}${a2}`)).toBe('AL');    // a word: the class of its first character
    expect(getUnitBidiClass('')).toBe('');
});

test('whether a line holds a unit that reads right to left', () => {
    expect(hasRightToLeftUnit(['a', 'b'])).toBe(false);
    expect(hasRightToLeftUnit(['1', '(', ')', '-'])).toBe(false);
    expect(hasRightToLeftUnit(['a', a1])).toBe(true);
    expect(hasRightToLeftUnit([h1])).toBe(true);
    expect(hasRightToLeftUnit([''])).toBe(false);
    expect(hasRightToLeftUnit([])).toBe(false);
    // explicit direction controls change the order of the units even without a strong right-to-left character
    for (const control of ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069']) {
        expect(hasRightToLeftUnit(['a', control, 'b'])).toBe(true);
    }
});

test('the levels of a line that reads one way only', () => {
    expect(resolveBidiLevels(['a', 'b', '1'], false)).toEqual([0, 0, 0]);
    expect(resolveBidiLevels([a1, ' ', a2], true)).toEqual([1, 1, 1]);
    expect(resolveBidiLevels([], true)).toEqual([]);
});

test('the order of a line that reads right to left', () => {
    expect(line(`${a1}${a2}${a3}`, true)).toEqual([a3, a2, a1]);
    expect(line(`${h1} 12`, true)).toEqual(['1', '2', ' ', h1]);
    // the whitespace at the end of the line is at the end on the screen, which is on the left
    expect(resolveBidiLevels([a1, ' '], true)).toEqual([1, 1]);
    expect(line(`${a1} ${a2} `, true)).toEqual([' ', a2, ' ', a1]);
});

test('a run that reads the other way keeps its own order', () => {
    // a number
    expect(line(`${a1} 123 ${a2}`, true)).toEqual([a2, ' ', '1', '2', '3', ' ', a1]);
    expect(line(`123 ${a1}`, true)).toEqual([a1, ' ', '1', '2', '3']);
    expect(resolveBidiLevels([a1, ' ', '1', '2', '3', ' ', a2], true)).toEqual([1, 1, 2, 2, 2, 1, 1]);
    expect(line(`${a1} ${ARABIC_DIGITS.join('')} ${a2}`, true)).toEqual([a2, ' ', ...ARABIC_DIGITS, ' ', a1]);
    // a word
    expect(line(`x ${a1}${a2} y`, false)).toEqual(['x', ' ', a2, a1, ' ', 'y']);
    expect(resolveBidiLevels(['x', ' ', a1, a2, ' ', 'y'], false)).toEqual([0, 0, 1, 1, 0, 0]);
    expect(line(`${a1} abc`, true)).toEqual(['a', 'b', 'c', ' ', a1]);
});

test('the units between two runs take the direction of the line', () => {
    // a neutral between a unit that reads left to right and one that reads right to left
    expect(line(`x-${a1}-y`, false)).toEqual(['x', '-', a1, '-', 'y']);
    expect(line(`${a1}-${a2}`, false)).toEqual([a2, '-', a1]);
    expect(line(`x ${a1} `, false)).toEqual(['x', ' ', a1, ' ']);
});

test('a European number that follows an Arabic letter is an Arabic number', () => {
    // the percent sign is a neutral after an Arabic number, and so comes before it: the line reads "50%".
    // After a left-to-right letter the number and the percent sign stay one run, and read "50%".
    expect(line(`${a1} 50%`, true)).toEqual(['%', '5', '0', ' ', a1]);
    expect(line('a 50%', false)).toEqual(['a', ' ', '5', '0', '%']);
    expect(resolveBidiLevels([a1, '5', '0'], true)).toEqual([1, 2, 2]);
    expect(resolveBidiLevels(['a', '5', '0'], false)).toEqual([0, 0, 0]);
    // the separators of a number belong to it
    expect(line('1,250.50', false)).toEqual(['1', ',', '2', '5', '0', '.', '5', '0']);
    expect(resolveBidiLevels(['1', ',', '5', ',', '0'], true)).toEqual([2, 2, 2, 2, 2]);
});

test('brackets', () => {
    // a bracket of a run that reads right to left is drawn mirrored
    expect(line(`(${a1}${a2})`, true)).toEqual(['(', a2, a1, ')']);
    // around a run that reads the other way they take the direction of the line, so that they stay around it
    expect(line(`${a1} (ab)`, true)).toEqual(['(', 'a', 'b', ')', ' ', a1]);
    expect(line(`${h1} (12)`, true)).toEqual(['(', '1', '2', ')', ' ', h1]);
    expect(line(`x (${a1}${a2}) y`, false)).toEqual(['x', ' ', '(', a2, a1, ')', ' ', 'y']);
    // when a unit inside reads the way of the line, they take the direction of the line whatever comes before
    expect(line(`${a1} (a)`, false)).toEqual([a1, ' ', '(', 'a', ')']);
    expect(line(`x ${a1} ${a2} (a)`, false)).toEqual(['x', ' ', a2, ' ', a1, ' ', '(', 'a', ')']);
    // when only units that read the other way are inside, they read that way if the nearest strong unit before
    // them does: the units before that one do not count
    expect(line(`${a1} (${a2})`, false)).toEqual(['(', a2, ')', ' ', a1]);
    expect(line(`${a1} x (${a2})`, false)).toEqual([a1, ' ', 'x', ' ', '(', a2, ')']);
    expect(line(`x ${a1} (${a2})`, false)).toEqual(['x', ' ', '(', a2, ')', ' ', a1]);
    // a number counts as a unit that reads right to left
    expect(line(`x ${ARABIC_DIGITS.join('')} (${a1})`, false)).toEqual(['x', ' ', '(', a1, ')', ' ', ...ARABIC_DIGITS]);
});

test('the pairing of brackets', () => {
    // a closing bracket closes the nearest opening bracket of its pair before it, whatever was opened after it
    expect(line(`x (${a1} [ ${a2} )`, false)).toEqual(['x', ' ', '(', a2, ' ', ']', ' ', a1, ' ', ')']);
    expect(line(`${a1} ( abc [ abc )`, true)).toEqual(['(', ' ', 'a', 'b', 'c', ' ', '[', ' ', 'a', 'b', 'c', ' ', ')', ' ', a1]);
    // a bracket without its other half takes the direction of the units around it, and is drawn mirrored
    expect(line(`x (${a1}] ${a2})`, false)).toEqual(['x', ' ', '(', a2, ' ', '[', a1, ')']);
    expect(line(`x [${a1})`, false)).toEqual(['x', ' ', '[', a1, ')']);
});

test('the unit drawn in place of a unit that reads right to left', () => {
    expect(getMirroredUnit('(')).toBe(')');
    expect(getMirroredUnit(')')).toBe('(');
    expect(getMirroredUnit('[')).toBe(']');
    expect(getMirroredUnit('{')).toBe('}');
    expect(getMirroredUnit('<')).toBe('>');
    expect(getMirroredUnit(a1)).toBe(a1);
    expect(getMirroredUnit('a')).toBe('a');
    expect(getMirroredUnit('5')).toBe('5');
    // not a pair of brackets
    expect(getMirroredUnit('"')).toBe('"');
    expect(getMirroredUnit('')).toBe('');
    // a word is not mirrored
    expect(getMirroredUnit(`${a1}${a2}`)).toBe(`${a1}${a2}`);
    expect(getMirroredCodePoint(0x28)).toBe(0x29);
    expect(isOpeningBracket(0x28)).toBe(true);
    expect(isOpeningBracket(0x29)).toBe(false);
    expect(isOpeningBracket(0x3C)).toBe(false);
    expect(getBidiClass(0x28)).toBe('');
});

test('the order of the levels (UAX #9, rule L2)', () => {
    expect(getVisualOrder([0, 0, 0])).toEqual([0, 1, 2]);
    expect(getVisualOrder([1, 1, 1])).toEqual([2, 1, 0]);
    expect(getVisualOrder([0, 1, 1, 0])).toEqual([0, 2, 1, 3]);
    expect(getVisualOrder([0, 1, 2, 1, 0])).toEqual([0, 3, 2, 1, 4]);
    expect(getVisualOrder([2, 2, 1, 1])).toEqual([3, 2, 0, 1]);
    expect(getVisualOrder([1, 2, 2, 1, 2, 2, 1])).toEqual([6, 4, 5, 3, 1, 2, 0]);
    expect(getVisualOrder([])).toEqual([]);
});

// Whether a browser gives a character a box of its own: a character that only gives a direction, a combining mark and
// a zero width character has none.
function hasBox (unit: string): boolean {
    const codePoint = unit.codePointAt(0) as number;
    return codePoint !== 0x061C && (codePoint < 0x200B || codePoint > 0x200F) && (codePoint < 0x202A || codePoint > 0x202E)
        && (codePoint < 0x2060 || codePoint > 0x206F) && getBidiClass(codePoint) !== 'NSM' && (codePoint < 0xFE00 || codePoint > 0xFE0F);
}

// The characters of a line a browser gives a box of their own, from the left to the right.
function shown (text: string, isRtl: boolean): string[] {
    const units = Array.from(text);

    return getVisualOrder(resolveBidiLevels(units, isRtl)).map((index) => units[index]).filter(hasBox);
}

// What Chrome makes of lines with embeddings, overrides and isolates, every character of a line a unit of its own.
// A run of one embedding level is resolved on its own and starts and ends in the direction of the higher of the levels
// on its two sides: neither a neutral nor a number looks past the embedding or the override next to it.
const EMBEDDING_LINES = [
    ['\u202a5…', false, ['5', '…']],
    ['\u202b5Z?a', false, ['5', 'Z', '?', 'a']],
    ['*\u202b!\\\u202c\u202cé-', false, ['*', '\\', '!', 'é', '-']],
    ['ב\u202a~א\u202c-.', false, ['~', 'א', 'ב', '-', '.']],
    ['ב\u202a~א\u202c-.', true, ['.', '-', '~', 'א', 'ב']],
    ['\u202e> \u202a', true, [' ', '>']],
    ['bا@ \u202a ', false, ['b', 'ا', '@', ' ', ' ']],
    ['\u202eمربا', true, ['ا', 'ب', 'ر', 'م']],
    ['\u202eab\u202c', true, ['b', 'a']],
    ['\u202dab\u202c', true, ['a', 'b']],
    // the LRO gives Arabic letters the L type, so they keep the logical order as a left-to-right run
    ['\u202dمرحبا\u202c', true, ['م', 'ر', 'ح', 'ب', 'ا']],
    ['0\u202b۹\u202cb', true, ['0', '۹', 'b']],
    ['0\u202b۹\u202cb؛۹', true, ['۹', '؛', '0', '۹', 'b']],
    ['0\u202b۹\u202c\u064eb؛۹', true, ['۹', '؛', 'b', '0', '۹']],
    ['x\u2067مر \u2069', false, ['x', 'ر', 'م', ' ']],
    ['x\u202eمر \u200d', false, ['x', 'ر', 'م', ' ']],
    ['x\u202bمر \u202a\u202c', false, ['x', 'ر', 'م', ' ']],
    ['x\u202bمر \u202c\u2068\u2069', false, ['x', 'ر', 'م', ' ']],
    ['x\u202bمر \u202c\u2067', false, ['x', 'ر', 'م', ' ']],
    ['x\u202bمر \u202c\u202c\u2009', false, ['x', 'ر', 'م', ' ', '\u2009']],
    ['\u00a0\u202e\u2002=👍#\u202c\u202a\u05b0\u202c👍۹ @"é', false, ['\u00a0', '#', '👍', '=', '\u2002', '👍', '۹', ' ', '@', '"', 'é']],
    ['\u00a0\u202e\u2002=👍#\u202c\u202a\u05b0\u202c👍۹ @"é', true, ['#', '👍', '=', '\u2002', '👍', '۹', ' ', '@', '"', 'é', '\u00a0']],
    ['a\u202b}\u2002\u2009\u202cby', false, ['a', '\u2009', '\u2002', '}', 'b', 'y']],
    ['a\u202b}\u2002\u2009\u202cb', true, ['a', '\u2009', '\u2002', '}', 'b']],
    ['\u202e\u0640א٬\u202c\u202b}\u2002\u2009\u202c~א\u2009', false, ['א', '~', '\u2009', '\u2002', '}', '٬', 'א', '\u0640', '\u2009']],
    ['\u202e\u0640א٬\u202c\u202b}\u2002\u2009\u202c~א\u2009', true, ['\u2009', 'א', '~', '\u2009', '\u2002', '}', '٬', 'א', '\u0640']],
    ['x\u202e\u2067\u05b0|\u2069\u202c\u0640', true, ['\u0640', 'x', '|']],
    // a format character is taken out of the line (X9): it does not part the numbers or the letters on its two sides
    ['1\u200b2', true, ['1', '2']],
    ['!1\u200b2?', true, ['?', '1', '2', '!']],
    ['Z0\u200b\u0665b', true, ['Z', '0', '\u0665', 'b']],
    ['abc\u200b123\u200bdef', true, ['a', 'b', 'c', '1', '2', '3', 'd', 'e', 'f']],
    ['\u0645\u0631\u062d\u0628\u0627 1\u200b234 \u0628\u0643', true, ['\u0643', '\u0628', ' ', '1', '2', '3', '4', ' ', '\u0627', '\u0628', '\u062d', '\u0631', '\u0645']],
] as [string, boolean, string[]][];
test.each(EMBEDDING_LINES)('%s read %s', (text, isRtl, expected) => {
    expect(shown(text, isRtl)).toEqual(expected);
});
