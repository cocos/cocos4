import { offAndOn } from './rtl-feature-switch';
import { UITransform } from '../../cocos/2d';
import { Label, Overflow, TextDirection, VerticalTextAlignment } from '../../cocos/2d/components';
import { fragmentText } from '../../cocos/2d/utils/text-utils';
import { Node } from '../../exports/base';
import { installCharLayoutEnv, layoutChar } from './char-layout-harness';

// Ordinary text as the engine broke its lines before the RTL work (commit 7ba4fa6090). These breaks are shared by
// the builds with and without the rtl-text feature, so a test that only compares the two builds cannot see a change
// of the shared line-breaking code. The expected values are recorded from the engine before that work. The cases
// whose break changed on purpose have their own tests in `text-utils.test.ts`.
const CASES: [string, number, string[]][] = [
    ['ab(cd)', 30, ['ab(', 'cd)']],
    ['a(bc)d', 30, ['a(', 'bc)', 'd']],
    ['foo(bar)baz', 40, ['foo(', 'bar)', 'baz']],
    ['(1)(2)(3)', 30, ['(1)', '(2)', '(3)']],
    ['abcdefghij', 35, ['abc', 'def', 'ghi', 'j']],
    ['Zażółć gęślą', 60, ['Zażółć', 'gęślą']],
    ['Привет мир', 60, ['Привет', 'мир']],
    ['这是一段中文文本', 60, ['这是一段中文', '文本']],
    ['abc😀xyz', 40, ['abc😀', 'xyz']],
    ['1234567890', 30, ['123', '456', '789', '0']],
    ['a.b.c', 20, ['a.', 'b.', 'c']],
    ['Hello World!', 30, ['Hel', 'lo', 'Wor', 'ld!']],
    ['one,two;three', 40, ['one,', 'two;', 'thre', 'e']],
    ['a) b', 20, ['a)', 'b']],
    ['ab cd', 25, ['ab', 'cd']],
    ['The quick ', 500, ['The quick ']],
];

// Every character is 10 wide, as in `text-utils.test.ts`.
const measure = (text: string): number => [...text].length * 10;

test.each(CASES)('break "%s" at %i as it did before the RTL work, with and without the feature', (text, width, lines) => {
    const [off, on] = offAndOn(() => fragmentText(text, measure(text), width, measure));
    expect(off).toEqual(lines);
    expect(on).toEqual(lines);
});

describe('narrow punctuation in a label', () => {
    beforeAll(installCharLayoutEnv);

    // A group that does not fit must not leave the closing bracket on a line of its own: the extra line used to
    // increase the height of RESIZE_HEIGHT, shrink the font of SHRINK and clip the closing bracket of CLAMP.
    test.each([Overflow.CLAMP, Overflow.RESIZE_HEIGHT, Overflow.SHRINK])(
        'keep the closing bracket of "ab(cd)" with the text at overflow %i',
        (overflow) => {
            const layout = layoutChar('ab(cd)', { overflow, width: 30, height: 80, fontSize: 40, wrap: true });
            expect(layout.parsedString).toEqual(['ab(', 'cd)']);
            expect(layout.fontSize).toBe(40);
        },
    );

    test.each([
        ['ab(cd)', 30, ['ab(', 'cd)']],
        ['测试（中文）', 60, ['测试（', '中文）']],
        ['测试「你好」', 60, ['测试「', '你好」']],
        ['ab( cd)', 32, ['ab(', 'cd)']],
        ['价格（3.14）', 60, ['价格（', '3.14）']],
        ['版本（1.0）', 60, ['版本（', '1.0）']],
        ['测试（中，文）', 80, ['测试（', '中，文）']],
        ['abc(a,b)', 36, ['abc(', 'a,b)']],
        ['价格（3.14）元', 70, ['价格（', '3.14）元']],
        ['AB(1)X', 26, ['AB(', '1)X']],
        ['第1章（上）完', 68, ['第1章（', '上）完']],
        ['测试（一）二', 60, ['测试（', '一）二']],
    ] as [string, number, string[]][])(
        'keep the bracket group of "%s" on the two lines the engine broke it into before the RTL work',
        (text, width, expected) => {
            const layouts = offAndOn(() => {
                const node = new Node('clamp');
                const transform = node.addComponent(UITransform);
                transform.setContentSize(width, 80);
                const label = node.addComponent(Label);
                label.fontSize = label.lineHeight = 40;
                label.verticalAlign = VerticalTextAlignment.TOP;
                label.overflow = Overflow.CLAMP;
                label.cacheMode = Label.CacheMode.NONE;
                label.enableWrapText = true;
                label.string = text;
                label.updateRenderData(true);

                return label.textLayoutData.parsedString.slice();
            });
            for (const lines of layouts) {
                expect(lines).toEqual(expected);
            }
        },
    );

    test.each(['۱۲۳ ۴۵۶', '١٢٣ ٤٥٦'])('keep the groups of Arabic digits in "%s" on two lines', (text) => {
        const node = new Node('rtl-digits');
        const transform = node.addComponent(UITransform);
        transform.setContentSize(18, 80);
        const label = node.addComponent(Label);
        label.fontSize = label.lineHeight = 40;
        label.verticalAlign = VerticalTextAlignment.TOP;
        label.overflow = Overflow.CLAMP;
        label.direction = TextDirection.RTL;
        label.enableWrapText = true;
        label.cacheMode = Label.CacheMode.NONE;
        label.string = text;
        label.updateRenderData(true);

        expect(label.textLayoutData.parsedString).toEqual(text.split(' '));
    });
});
