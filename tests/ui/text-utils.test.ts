import { fragmentText, getSymbolAt, getSymbolLength, getSymbolCodeAt } from "../../cocos/2d/utils/text-utils";

// A font in which every character is 10 wide.
function measureText(text: string): number {
    let width = 0;
    for (const character of text) {
        width += 10;
    }
    return width;
}

// The zero width characters have no width on a canvas; a family emoji is no wider than its visible emoji.
const ZERO_WIDTH = new Set(['\u200B', '\u200C', '\u200D', '\u2060', '\uFE0F']);
function measureVisibleText(text: string): number {
    let width = 0;
    for (const character of text) {
        if (!ZERO_WIDTH.has(character)) {
            width += 10;
        }
    }
    return width;
}

const wrapText = (text: string, maxWidth: number): string[] => fragmentText(text, measureText(text), maxWidth, measureText);
const wrapVisibleText = (text: string, maxWidth: number): string[] => fragmentText(text, measureVisibleText(text), maxWidth, measureVisibleText);
const withoutWhitespace = (text: string): string => text.replace(/\s/gu, '');

test('fragmentText', () => {
    const wrap = (text: string, maxWidth: number): string[] => fragmentText(text, measureText(text), maxWidth, measureText);

    expect(wrap('', 100)).toEqual(['']);

    // Words are not split, whatever script they are written in
    expect(wrap('The quick brown fox jumps', 110)).toEqual(['The quick ', 'brown fox', 'jumps']);
    // Arabic: "this is a long text to test wrapping"
    expect(wrap('هذا نص تجريبي طويل لاختبار الالتفاف', 90)).toEqual(['هذا نص', 'تجريبي', 'طويل', 'لاختبار', 'الالتفاف']);
    // Arabic with English words
    expect(wrap('أنا أحب Cocos Creator كثيرا', 75)).toEqual(['أنا أحب', 'Cocos', 'Creator', 'كثيرا']);
    // Hebrew
    expect(wrap('זהו טקסט ארוך לבדיקת שבירת שורות', 75)).toEqual(['זהו', 'טקסט', 'ארוך', 'לבדיקת', 'שבירת', 'שורות']);
    // Hindi, broken into the lines the legacy line breaker made of it
    expect(wrap('यह एक लंबा पाठ है', 70)).toEqual(['यह एक ल', 'ंबा पाठ', 'है']);
    expect(wrap('Zażółć gęślą', 60)).toEqual(['Zażółć', 'gęślą']);

    // Punctuation stays with the word before it
    expect(wrap('مرحبا, كيف حالك؟', 65)).toEqual(['مرحبا,', 'كيف', 'حالك؟']);

    // A word that is wider than the line is still split
    expect(wrap('مرحبا بك في العالم', 50)).toEqual(['مرحبا', 'بك', 'في', 'العال', 'م']);

    // A line may still break between any two characters of the scripts that do not separate words with spaces
    expect(wrap('这是一段中文文本', 60)).toEqual(['这是一段中文', '文本']);
    expect(wrap('Hello 世界 这是一个混合文本 test', 95)).toEqual(['Hello 世界 ', '这是一个混合文本', 'test']);

    // A text that reads left to right keeps the space its first line ends with, as it did before the rtl-text work;
    // the lines after it take the spaces at their ends out
    expect(wrap('ab cd', 25)).toEqual(['ab', 'cd']);
    expect(wrap('ab  cd', 30)).toEqual(['ab ', 'cd']);
    expect(wrap('ab  ', 30)).toEqual(['ab ']);
    // The line keeps the spaces it starts with
    expect(wrap('  ab cd', 50)).toEqual(['  ab ', 'cd']);
    // A paragraph that fits is a line as it is written, its spaces at both ends included
    expect(wrap('The quick ', 500)).toEqual(['The quick ']);
    expect(wrap('  The quick  ', 500)).toEqual(['  The quick  ']);
});

test('a wrapped text with zero width joiners keeps every character once', () => {
    // Arabic letters joined by a joiner, and an emoji whose heart is a character of the basic plane: the joiner is a
    // symbol of its own after these characters, and must not be counted twice or left out of the lines
    for (const text of ['ب\u200Dب', '❤\uFE0F\u200D🔥']) {
        for (const maxWidth of [10, 20, 30]) {
            expect(withoutWhitespace(wrapText(text, maxWidth).join(''))).toBe(withoutWhitespace(text));
            expect(withoutWhitespace(wrapVisibleText(text, maxWidth).join(''))).toBe(withoutWhitespace(text));
        }
    }
});

test('a word joiner keeps the characters on its two sides on one line', () => {
    // The joiner has no width: a and b are 20 wide together, and fit a line of that width
    expect(wrapVisibleText('a\u2060b c', 20)).toEqual(['a\u2060b', 'c']);
    // A word joiner after a word uses the new line breaker, which keeps the joiner with its two sides.
    expect(wrapVisibleText('X 3\u2060kg', 40)).toEqual(['X', '3\u2060kg']);
});

test('ordinary text keeps the legacy line breaks at opening brackets', () => {
    expect(wrapText('hello (world)', 70)).toEqual(['hello (', 'world)']);
    expect(wrapText('hello (world)', 120)).toEqual(['hello (world', ')']);
});

test('a text that reads right to left does not leave an opening bracket at the end of a line', () => {
    expect(wrapText('مرحبا (بك)', 70)).toEqual(['مرحبا', '(بك)']);
});

test('a line with leading whitespace, a supplementary-plane letter, a digit and Arabic letters makes progress', () => {
    const text = '\t\u{1F1E7}2م';
    for (const wrap of [wrapText, wrapVisibleText]) {
        const lines = wrap(text, 20);
        expect(withoutWhitespace(lines.join(''))).toBe(withoutWhitespace(text));
        expect(lines.length).toBeGreaterThan(1);
    }
});

test('getSymbolLength', function () {
    let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
    expect(getSymbolLength('')).toEqual(0);
    expect(getSymbolLength('w')).toEqual(1);
    expect(getSymbolLength('中')).toEqual(1);
    expect(getSymbolLength('👨‍👩‍👧‍👦')).toEqual(1);
    expect(getSymbolLength(txt)).toEqual(6);
});

test('getSymbolAt', function () {
    let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
    expect(getSymbolAt('', 0)).toStrictEqual('');
    expect(getSymbolAt(txt, 0)).toStrictEqual('w');
    expect(getSymbolAt(txt, 1)).toStrictEqual('大');
    expect(getSymbolAt(txt, 2)).toStrictEqual('熊');
    expect(getSymbolAt(txt, 3)).toStrictEqual('🐻');
    expect(getSymbolAt(txt, 4)).toStrictEqual('👨‍👩‍👧‍👦');
    expect(getSymbolAt(txt, 5)).toStrictEqual('🐼');
    
});

// A zero width joiner after a character of the basic planes is a symbol of its own. It used to be left out of the
// symbols, which took it from the characters it joins.
test('a zero width joiner is a symbol of its own where no character of the astral planes comes before it', function () {
    const joined = '\u0628\u200D\u0628';
    expect(getSymbolLength(joined)).toEqual(3);
    expect(getSymbolAt(joined, 1)).toStrictEqual('\u200D');
    expect(getSymbolAt(joined, 2)).toStrictEqual('\u0628');
    // the joiners that make a sequence of characters of the astral planes one symbol still do, at the end too
    expect(getSymbolLength('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toEqual(1);
    expect(getSymbolLength('\u{1F468}\u200D')).toEqual(1);
    expect(getSymbolAt('\u{1F468}\u200D', 0)).toStrictEqual('\u{1F468}\u200D');
    // a character of the astral planes after a joiner of its own
    const heart = '\u2764\uFE0F\u200D\u{1F525}';
    expect(getSymbolLength(heart)).toEqual(4);
    expect(getSymbolAt(heart, 2)).toStrictEqual('\u200D');
    expect(getSymbolAt(heart, 3)).toStrictEqual('\u{1F525}');
});

test('getSymbolCodeAt', function () {
    let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
    expect(getSymbolCodeAt(txt, 0)).toStrictEqual('119');
    expect(getSymbolCodeAt(txt, 1)).toStrictEqual('22823');
    expect(getSymbolCodeAt(txt, 2)).toStrictEqual('29066');
    //  emoji = utf-16 encoding = decimal = output result
    //  🐻 = 0xDB3D 0xDC38 = 55357 56379 = 5535756379;
    //  👨‍👩‍👧‍👦 = 0xDB3D 0xDC68 0x200D 0xDB3D 0xDC69 0x200D 0xDB3D 0xDC67 0x200D 0xDB3D 0xDC66 = 55357 56424 8205 55357 56425 8205 55357 56423 8205 55357 56422 = 5535756424820555357564258205553575642382055535756422;
    //  🐼 = 0xDB3D 0xDC3C = 55357 56380 = 5535756380
    expect(getSymbolCodeAt(txt, 3)).toStrictEqual('5535756379'); // 🐻
    expect(getSymbolCodeAt(txt, 4)).toStrictEqual('5535756424820555357564258205553575642382055535756422'); // 👨‍👩‍👧‍👦
    expect(getSymbolCodeAt(txt, 5)).toStrictEqual('5535756380'); // 🐼
});

// The following test cases are closed because the test interfaces are not exported.
// test('getSymbolStartIndex', function () {
//     let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
//     expect(getSymbolStartIndex(txt, 0)).toEqual(0);
//     expect(getSymbolStartIndex(txt, 1)).toEqual(1);
//     expect(getSymbolStartIndex(txt, 2)).toEqual(2);

//     expect(getSymbolStartIndex(txt, 3)).toEqual(3);
//     expect(getSymbolStartIndex(txt, 4)).toEqual(3);

//     expect(getSymbolStartIndex(txt, 5)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 6)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 7)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 8)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 9)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 10)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 11)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 12)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 13)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 14)).toEqual(5);
//     expect(getSymbolStartIndex(txt, 15)).toEqual(5);

//     expect(getSymbolStartIndex(txt, 16)).toEqual(16);
//     expect(getSymbolStartIndex(txt, 17)).toEqual(16);
//     expect(getSymbolStartIndex(txt, 18)).toEqual(txt.length);
// });

// test('getSymbolEndIndex', function () {
//     let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
//     expect(getSymbolEndIndex(txt, 0)).toEqual(0);
//     expect(getSymbolEndIndex(txt, 1)).toEqual(1);
//     expect(getSymbolEndIndex(txt, 2)).toEqual(2);

//     expect(getSymbolEndIndex(txt, 3)).toEqual(4);
//     expect(getSymbolEndIndex(txt, 4)).toEqual(4);

//     expect(getSymbolEndIndex(txt, 5)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 6)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 7)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 8)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 9)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 10)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 11)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 12)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 13)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 14)).toEqual(15);
//     expect(getSymbolEndIndex(txt, 15)).toEqual(15);

//     expect(getSymbolEndIndex(txt, 16)).toEqual(17);
//     expect(getSymbolEndIndex(txt, 17)).toEqual(17);
//     expect(getSymbolEndIndex(txt, 18)).toEqual(txt.length);
// });

// test('_safeSubstring', function () {
//     let txt = 'w大熊🐻👨‍👩‍👧‍👦🐼';
//     expect(_safeSubstring(txt, 0)).toStrictEqual(txt);
//     expect(_safeSubstring(txt, 1)).toStrictEqual('大熊🐻👨‍👩‍👧‍👦🐼');
//     expect(_safeSubstring(txt, 2)).toStrictEqual('熊🐻👨‍👩‍👧‍👦🐼');
//     expect(_safeSubstring(txt, 3)).toStrictEqual('🐻👨‍👩‍👧‍👦🐼');
//     expect(_safeSubstring(txt, 4)).toStrictEqual('👨‍👩‍👧‍👦🐼');
//     expect(_safeSubstring(txt, 5)).toStrictEqual('👨‍👩‍👧‍👦🐼');
//     expect(_safeSubstring(txt, 6)).toStrictEqual('🐼');
//     expect(_safeSubstring(txt, 16)).toStrictEqual('🐼');
//     expect(_safeSubstring(txt, 17)).toStrictEqual('');

//     expect(_safeSubstring(txt, 0, 1)).toStrictEqual('w');
//     expect(_safeSubstring(txt, 1, 2)).toStrictEqual('大');
//     expect(_safeSubstring(txt, 1, 3)).toStrictEqual('大熊');
//     expect(_safeSubstring(txt, 3, 4)).toStrictEqual('🐻');
//     expect(_safeSubstring(txt, 3, 5)).toStrictEqual('🐻');
//     expect(_safeSubstring(txt, 4, 6)).toStrictEqual('👨‍👩‍👧‍👦');
//     expect(_safeSubstring(txt, 8, 12)).toStrictEqual('');
//     expect(_safeSubstring(txt, 4, 3)).toStrictEqual('');
//     expect(_safeSubstring(txt, 15, 8)).toStrictEqual('');

//     let txt1 = '😉🚗';
//     expect(_safeSubstring(txt1, 1)).toStrictEqual('🚗');
//     expect(_safeSubstring(txt1, 0, 1)).toStrictEqual('😉');
//     expect(_safeSubstring(txt1, 0, 2)).toStrictEqual('😉');
//     expect(_safeSubstring(txt1, 0, 3)).toStrictEqual('😉🚗');
//     expect(_safeSubstring(txt1, 0, 4)).toStrictEqual('😉🚗');
//     expect(_safeSubstring(txt1, 1, 2)).toStrictEqual('');
//     expect(_safeSubstring(txt1, 1, 3)).toStrictEqual('🚗');
//     expect(_safeSubstring(txt1, 2, 3)).toStrictEqual('🚗');
//     expect(_safeSubstring(txt1, 2, 4)).toStrictEqual('🚗');
// });
