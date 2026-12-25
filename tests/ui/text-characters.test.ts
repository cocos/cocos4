import { getBidiClass, getFirstStrongDirection, isStrongRtlChar, isWordChar } from "../../cocos/2d/utils/text-characters";

test('getBidiClass', () => {
    // the blanks are whitespace in the bidirectional algorithm too, those above U+0020 among them
    for (const codePoint of [0x000C, 0x0020, 0x1680, 0x2000, 0x200A, 0x2028, 0x205F, 0x3000]) {
        expect(getBidiClass(codePoint)).toBe('WS');
    }
});

test('isStrongRtlChar', () => {
    expect(isStrongRtlChar(0x627)).toBeTruthy();   // Arabic letter alef
    expect(isStrongRtlChar(0x5D0)).toBeTruthy();   // Hebrew letter alef
    expect(isStrongRtlChar(0x61F)).toBeTruthy();   // Arabic question mark
    expect(isStrongRtlChar(0x200F)).toBeTruthy();  // right-to-left mark
    expect(isStrongRtlChar(0x41)).toBeFalsy();     // Latin letter A
    expect(isStrongRtlChar(0x669)).toBeFalsy();    // Arabic-Indic digit nine
    expect(isStrongRtlChar(0x200E)).toBeFalsy();   // left-to-right mark
    expect(isStrongRtlChar(0x4E2D)).toBeFalsy();   // CJK unified ideograph
});

test('isWordChar', () => {
    expect(isWordChar(0x41)).toBeTruthy();         // Latin letter A
    expect(isWordChar(0x627)).toBeTruthy();        // Arabic letter alef
    expect(isWordChar(0x651)).toBeTruthy();        // Arabic shadda, a combining mark
    expect(isWordChar(0x30)).toBeTruthy();         // digit zero
    expect(isWordChar(0x200D)).toBeTruthy();       // zero width joiner
    expect(isWordChar(0x20)).toBeFalsy();          // space
    expect(isWordChar(0x2E)).toBeFalsy();          // full stop
    expect(isWordChar(0x61F)).toBeFalsy();         // Arabic question mark
    expect(isWordChar(0x1F600)).toBeFalsy();       // emoji
    expect(isWordChar(0x4E2D)).toBeFalsy();        // lines may break between two ideographs
    expect(isWordChar(0xE01)).toBeFalsy();         // Thai
});

test('getFirstStrongDirection', () => {
    // No strong character
    expect(getFirstStrongDirection('')).toBe('');
    expect(getFirstStrongDirection('123 !? ()')).toBe('');
    expect(getFirstStrongDirection('\u{1F600}')).toBe('');

    // Digits, punctuation and emoji before the first letter are skipped
    expect(getFirstStrongDirection('Hello')).toBe('ltr');
    expect(getFirstStrongDirection('123 Hello')).toBe('ltr');
    expect(getFirstStrongDirection('٥٥ Hello')).toBe('ltr');
    expect(getFirstStrongDirection('مرحبا')).toBe('rtl');
    expect(getFirstStrongDirection('123 مرحبا')).toBe('rtl');
    expect(getFirstStrongDirection('!مرحبا')).toBe('rtl');
    expect(getFirstStrongDirection('(مرحبا بك)')).toBe('rtl');
    expect(getFirstStrongDirection('\u{1F600} مرحبا')).toBe('rtl');
    expect(getFirstStrongDirection('זהו טקסט')).toBe('rtl');
    expect(getFirstStrongDirection('I love Cocos Creator كثيرا')).toBe('ltr');
    expect(getFirstStrongDirection('这是一段中文')).toBe('ltr');
    expect(getFirstStrongDirection('这是中文 مرحبا')).toBe('ltr');

    // The content of an isolate does not decide
    expect(getFirstStrongDirection('\u2067مرحبا\u2069 Hello')).toBe('ltr');
    expect(getFirstStrongDirection('\u2066abc\u2069 مرحبا')).toBe('rtl');

    // A combining mark that comes first is no letter: the first letter after it decides, as it does for `dir="auto"` in
    // a browser. The code points are written out so that the mark is seen to come before the letter
    expect(getFirstStrongDirection(String.fromCodePoint(0x0301, 0x0628))).toBe('rtl');
    expect(getFirstStrongDirection(String.fromCodePoint(0x0301, 0x0628, 0x0020, 0x0061))).toBe('rtl');
    expect(getFirstStrongDirection(String.fromCodePoint(0x0301, 0x0061))).toBe('ltr');
    expect(getFirstStrongDirection(String.fromCodePoint(0x0301, 0x0061, 0x0020, 0x0628))).toBe('ltr');
    expect(getFirstStrongDirection(String.fromCodePoint(0x0654, 0x0648))).toBe('rtl');
    expect(getFirstStrongDirection(String.fromCodePoint(0x0610, 0x0061))).toBe('ltr');
});
