import { installCharLayoutEnv, measureText } from './char-layout-harness';
import { UITransform } from '../../cocos/2d';
import { Label, Overflow, VerticalTextAlignment } from '../../cocos/2d/components';
import { Node } from '../../exports/base';
import { fragmentText } from '../../cocos/2d/utils/text-utils';

beforeAll(installCharLayoutEnv);

const measure = (text: string): number => measureText(text.replace(/\u2060/g, ''));

test.each([
    ['¥99 1\u2060折', 28],
    ['123 1\u2060元', 29],
    ['رقم (١)', 18],
    ['سعر (1)', 20],
    ['۱۲۳ (۴)', 18],
    // A soft wrap must keep the entire left word, including its marks, with the joined symbol.
    ['لاعب عَلِيّ\u2060⭐', 59],
    ['价格 12\u2060元', 61],
    ['XY １２\u2060个', 60],
    ['خصم 10\u2060٪', 39],
    ['X 3\u2060\u2060kg', 28],
    ['X 1\u20602\u2060元', 36],
    ['X $\u206012\u2060元', 42],
    ['X ⭐\uFE0F\u206010\u2060级', 62],
    ['بَ\u2060⭐ !', 16],
    // Spaces discarded by a soft wrap must not push a fitting unit onto an extra line.
    ['رقم (١) ', 18],
    ['رقم (١) (٢)', 18],
    ['رقم\t(١)', 18],
    ['¥99 1\u2060折 1', 28],
] as [string, number][])('keep each fitting unit of "%s" on one line', (text, width) => {
    const expected = text.trim().split(/\s+/);
    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    transform.setContentSize(width, expected.length * 40);
    const label = node.addComponent(Label);
    label.fontSize = label.lineHeight = 40;
    label.verticalAlign = VerticalTextAlignment.TOP;
    label.overflow = Overflow.CLAMP;
    label.enableWrapText = true;
    label.cacheMode = Label.CacheMode.NONE;
    label.string = 'a';
    label.updateRenderData(true);
    const context = label.assemblerData!.context!;
    context.measureText = (text: string) => ({ width: measure(text) }) as TextMetrics;
    label.string = text;
    label.updateRenderData(true);

    expect(expected.every((unit) => measure(unit) <= width)).toBe(true);
    expect(label.textLayoutData.parsedString).toEqual(expected);
});

test('an oversized joined number still wraps without losing digits or separating its last digit from the unit', () => {
    const text = '123\u2060元';
    expect(fragmentText(text, measure(text), 28, measure)).toEqual(['12', '3\u2060元']);
});

test.each(['X 3\u2060元', 'X $\u206010', 'X 3\u2060kg'])('keep the word joiner in "%s" inside a line', (text) => {
    const mono = (text: string): number => [...text.replace(/\u2060/g, '')].length * 10;
    const lines = fragmentText(text, mono(text), mono(text) - 10, mono);

    expect(lines.map((line) => line.trim())).toEqual(text.split(' '));
});
