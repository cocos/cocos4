import { UITransform } from '../../cocos/2d';
import { HorizontalTextAlignment, Label, Overflow } from '../../cocos/2d/components';
import { RichText } from '../../cocos/2d/components/rich-text';
import { fragmentText } from '../../cocos/2d/utils/text-utils';
import { Node, Scene, director } from '../../exports/base';
import { installCharLayoutEnv, layoutChar } from './char-layout-harness';
import { fontOfOracle, layoutBitmap, readLayoutOracle } from './bmfont-layout-harness';

beforeAll(installCharLayoutEnv);

function richTextSegments (): Label[] {
    const scene = new Scene('rich');
    director.runSceneImmediate(scene);
    const node = new Node('root');
    scene.addChild(node);
    node.addComponent(UITransform);
    const rich = node.addComponent(RichText);
    rich.cacheMode = Label.CacheMode.CHAR;
    rich.verticalAlign = Label.VerticalAlign.BOTTOM;
    rich.string = 'مرحبا Cocos <color=#00ff00>Creator</color>';
    return node.children.map((child) => child.getComponent(Label)!);
}

test('RichText keeps the space between two LTR words across a color change', () => {
    const labels = richTextSegments();
    const first = labels.find((label) => label.string.startsWith('Cocos'))!;
    const second = labels.find((label) => label.string === 'Creator')!;
    // The harness assigns 10 px to each Latin letter and 5 px to a space. The first five quads represent Cocos.
    const data = first.renderData!.data;
    const right = first.node.position.x + Math.max(...data.slice(0, 20).map((v) => v.x));
    const left = second.node.position.x + Math.min(...second.renderData!.data.map((v) => v.x));
    expect(left - right).toBeCloseTo(5);
});

test('RichText preserves vertical alignment when splitting a mixed segment', () => {
    expect(richTextSegments().map((label) => label.verticalAlign))
        .toEqual([Label.VerticalAlign.BOTTOM, Label.VerticalAlign.BOTTOM, Label.VerticalAlign.BOTTOM]);
});

// Typographic widths measured with Core Text and Geeza Pro at 40 px on macOS.
const widths: Record<string, number> = {
    "": 0,
    "م": 16.275,
    "مُ": 16.275,
    "مُح": 38.463,
    "مُحَ": 38.463,
    "مُحَم": 58.409,
    "مُحَمَ": 58.409,
    "مُحَمَّ": 58.409,
    "مُحَمَّد": 76.004,
    "ُ": 0,
    "ُح": 23.363,
    "ُحَ": 23.363,
    "ُحَم": 40.85,
    "ُحَمَ": 40.85,
    "ُحَمَّ": 40.85,
    "ُحَمَّد": 58.445,
    "ح": 23.363,
    "حَ": 23.363,
    "حَم": 40.85,
    "حَمَ": 40.85,
    "حَمَّ": 40.85,
    "حَمَّد": 58.445,
    "َ": 0,
    "َم": 16.275,
    "َمَ": 16.275,
    "َمَّ": 16.275,
    "َمَّد": 33.87,
    "مَ": 16.275,
    "مَّ": 16.275,
    "مَّد": 33.87,
    "َّ": 0,
    "َّد": 16.311,
    "ّ": 0,
    "ّد": 16.311,
    "د": 16.311,
    "مر": 33.87,
    "مرح": 53.58,
    "مرحب": 80.416,
    "مرحبا": 78.354,
    "مرحبا ": 90.832,
    "مرحبا ب": 116.42,
    "مرحبا با": 114.394,
    "مرحبا بال": 133.4,
    "مرحبا بالع": 142.495,
    "مرحبا بالعا": 152.369,
    "مرحبا بالعال": 171.374,
    "مرحبا بالعالم": 177.957,
    "ر": 16.311,
    "رح": 36.022,
    "رحب": 62.857,
    "رحبا": 60.796,
    "رحبا ": 73.273,
    "رحبا ب": 98.861,
    "رحبا با": 96.835,
    "رحبا بال": 115.841,
    "رحبا بالع": 124.937,
    "رحبا بالعا": 134.81,
    "رحبا بالعال": 153.816,
    "رحبا بالعالم": 160.398,
    "حب": 50.199,
    "حبا": 48.137,
    "حبا ": 60.615,
    "حبا ب": 86.203,
    "حبا با": 84.177,
    "حبا بال": 103.183,
    "حبا بالع": 112.278,
    "حبا بالعا": 122.152,
    "حبا بالعال": 141.157,
    "حبا بالعالم": 147.74,
    "ب": 25.588,
    "با": 23.562,
    "با ": 36.04,
    "با ب": 61.627,
    "با با": 59.602,
    "با بال": 78.608,
    "با بالع": 87.703,
    "با بالعا": 97.577,
    "با بالعال": 116.582,
    "با بالعالم": 123.165,
    "ا": 11.7,
    "ا ": 24.177,
    "ا ب": 49.765,
    "ا با": 47.74,
    "ا بال": 66.745,
    "ا بالع": 75.841,
    "ا بالعا": 85.714,
    "ا بالعال": 104.72,
    "ا بالعالم": 111.302,
    " ": 12.477,
    " ب": 38.065,
    " با": 36.04,
    " بال": 55.045,
    " بالع": 64.141,
    " بالعا": 74.014,
    " بالعال": 93.02,
    " بالعالم": 99.602,
    "بال": 42.568,
    "بالع": 51.664,
    "بالعا": 61.537,
    "بالعال": 80.542,
    "بالعالم": 87.125,
    "ال": 30.705,
    "الع": 39.801,
    "العا": 49.675,
    "العال": 68.68,
    "العالم": 75.262,
    "ل": 19.005,
    "لع": 28.101,
    "لعا": 37.975,
    "لعال": 56.98,
    "لعالم": 63.562,
    "ع": 23.363,
    "عا": 30.398,
    "عال": 49.403,
    "عالم": 55.986,
    "الم": 37.288,
    "لم": 25.588
};
function measure (text: string): number {
    if (!(text in widths)) throw new Error('Missing width for ' + text);
    return widths[text];
}

test('Canvas line breaks keep shadda with its base letter', () => {
    const s = 'مُحَمَّد';
    const lines = fragmentText(s, measure(s), 60, measure);
    expect(lines.join('')).toBe(s);
    expect(lines.filter((line) => /^[\u064b-\u065f]/.test(line))).toEqual([]);
});

test('Canvas checks the actual width of the shaped prefix', () => {
    const s = 'مرحبا بالعالم';
    const lines = fragmentText(s, measure(s), 31, measure);
    expect(lines.join('')).toBe(s.replace(' ', ''));
    expect(Math.max(...lines.map(measure))).toBeLessThanOrEqual(31);
});

function tilesLeftToRight (layout: {letters: {valid: boolean; tile: string; x: number}[]}): string {
    return layout.letters.filter((l) => l.valid).sort((a, b) => a.x - b.x).map((l) => l.tile).join('');
}

// Expected visual order from ICU ubidi_writeReordered with base level zero.
describe.each([
    ['A ١ ٢ B', 'A ٢ ١ B'],
    ['A ١٢ / ٣٤ B', 'A ٣٤ / ١٢ B'],
])('Arabic-Indic digit groups in %s', (digits, expectedDigits) => {
    test('CHAR reorders groups and keeps digits within a group', () => {
        expect(tilesLeftToRight(layoutChar(digits))).toBe(expectedDigits);
    });

    test('BMFont reorders groups and keeps digits within a group', () => {
        const font = fontOfOracle(readLayoutOracle('arial-40.json'));
        expect(tilesLeftToRight(layoutBitmap(digits, { font }))).toBe(expectedDigits);
    });
});

test('BMFont keeps non-rendering direction controls for bidi resolution', () => {
    const font = fontOfOracle(readLayoutOracle('arial-40.json'));
    const layout = layoutBitmap('A\u202eBCD\u202cE', { font });
    expect(tilesLeftToRight(layout)).toBe('ADCBE');
});

test('BMFont keeps a lam-alef ligature that fits before a line break', () => {
    const font = fontOfOracle(readLayoutOracle('arial-40.json'));
    const options = { font, width: 50, overflow: Overflow.RESIZE_HEIGHT };
    const prefix = layoutBitmap('سلا', options);
    expect(prefix.linesWidth[0]).toBeLessThanOrEqual(options.width);
    expect(layoutBitmap('سلام', options).parsedString).toEqual(['سلا', 'م']);
});

// Extension of the current multi-symbol CLAMP policy to one symbol.
test.each([2, 4])('CLAMP clips a single Arabic tile and its UVs to %i px', (width) => {
    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    const label = node.addComponent(Label);
    label.string = '';
    label.cacheMode = Label.CacheMode.CHAR;
    label.overflow = Overflow.CLAMP;
    label.enableWrapText = false;
    label.horizontalAlign = HorizontalTextAlignment.LEFT;
    label.fontSize = 40;
    label.string = 'ب';
    transform.setContentSize(width, 60);
    label.updateRenderData(true);
    const vertices = label.renderData!.data;
    expect(vertices.length).toBe(4);
    expect(Math.min(...vertices.map((v) => v.x))).toBeCloseTo(-width / 2);
    expect(Math.max(...vertices.map((v) => v.x))).toBeCloseTo(width / 2);
    expect(vertices[1].u - vertices[0].u).toBeCloseTo(width / 1024, 5);
});
