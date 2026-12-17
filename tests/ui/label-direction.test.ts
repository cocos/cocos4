import { UITransform } from "../../cocos/2d";
import { HorizontalTextAlignment, Label, Overflow, TextDirection } from "../../cocos/2d/components";
import { RichText } from "../../cocos/2d/components/rich-text";
import { CanvasPool } from "../../cocos/2d/assembler/label/font-utils";
import { Batcher2D } from "../../cocos/2d/renderer/batcher-2d";
import { Node, Scene, director } from "../../exports/base";

interface IDrawnText {
    text: string;
    x: number;
    textAlign: string;
    direction: string;
}

interface IFilledRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

// A 2D context in which every character is 10 wide and that records what it is asked to draw. What `direction` is
// to it is left to the two kinds of context below.
class Context2D {
    public font = '10px sans-serif';
    public textAlign = 'start';
    public textBaseline = 'alphabetic';
    public fillStyle = '#000';
    public strokeStyle = '#000';
    public lineWidth = 1;
    public lineJoin = 'miter';
    public shadowColor = 'transparent';
    public shadowBlur = 0;
    public shadowOffsetX = 0;
    public shadowOffsetY = 0;
    public readonly drawn: IDrawnText[] = [];
    public readonly rects: IFilledRect[] = [];

    public measureText (text: string): { width: number } {
        let width = 0;
        for (const character of text) {
            width += 10;
        }

        return { width };
    }

    public fillText (text: string, x: number): void {
        this.drawn.push({ text, x, textAlign: this.textAlign, direction: this.direction });
    }

    public strokeText (text: string, x: number): void {
        this.fillText(text, x);
    }
    public clearRect (): void {}
    public fillRect (x: number, y: number, width: number, height: number): void {
        this.rects.push({ x, y, width, height });
    }
    public save (): void {}
    public restore (): void {}
}

// The canvas of a browser: `direction` is a property of its prototype, which is how the engine tells that the context
// takes the direction it is set to.
class FakeContext2D extends Context2D {
    private _direction = 'ltr';
    public get direction (): string {
        return this._direction;
    }
    public set direction (value: string) {
        this._direction = value;
    }
}

// The context of a native platform: an object of the adapter, which keeps `direction` as a property of its own and
// lays a text out from its first strong character, whatever the context is set to.
class NativeContext2D extends Context2D {
    public direction = 'ltr';
}

// The class of the context `getContext` gives out; a test changes it to model another platform
let contextClass: typeof Context2D = FakeContext2D;

beforeAll(() => {
    // @ts-expect-error
    director.root!._batcher = new Batcher2D(director.root!);

    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        const element = this as HTMLCanvasElement & { __context2d?: Context2D };
        if (!element.__context2d) {
            element.__context2d = new contextClass();
        }

        return element.__context2d;
    } as any);
});

function createLabel (string: string, width: number, setup?: (label: Label) => void): Label {
    const node = new Node('label');
    node.addComponent(UITransform).setContentSize(width, 100);
    const label = node.addComponent(Label);
    label.horizontalAlign = HorizontalTextAlignment.LEFT;
    label.string = string;
    if (setup) {
        setup(label);
    }
    label.updateRenderData(true);

    return label;
}

function context (label: Label): Context2D {
    return label.assemblerData!.context as unknown as FakeContext2D;
}

// The text the label has drawn, one entry per line
function drawnText (label: Label): IDrawnText[] {
    return context(label).drawn;
}

test('label.direction defaults to AUTO', () => {
    const node = new Node('label');
    node.addComponent(Label);

    expect((node.getComponent(Label) as Label).direction).toBe(TextDirection.AUTO);
});

test('label direction is taken from the first strong character of each paragraph', () => {
    // An Arabic paragraph is drawn right-to-left, which puts the trailing '!' at the left end
    expect(drawnText(createLabel('مرحبا!', 100))).toEqual([{ text: 'مرحبا!', x: 0, textAlign: 'left', direction: 'rtl' }]);

    // An English paragraph stays left-to-right even when it ends with Arabic
    expect(drawnText(createLabel('I love Cocos Creator كثيرا', 500)))
        .toEqual([{ text: 'I love Cocos Creator كثيرا', x: 0, textAlign: 'left', direction: 'ltr' }]);

    // Paragraphs are decided one by one
    const label = createLabel('Hello\nمرحبا', 100);
    expect(label.textLayoutData.parsedString).toEqual(['Hello', 'مرحبا']);
    expect(drawnText(label)).toEqual([
        { text: 'Hello', x: 0, textAlign: 'left', direction: 'ltr' },
        { text: 'مرحبا', x: 0, textAlign: 'left', direction: 'rtl' },
    ]);
});

test('label direction can be set explicitly', () => {
    const arabic = createLabel('مرحبا!', 100, (label) => { label.direction = TextDirection.LTR; });
    expect(drawnText(arabic)[0].direction).toBe('ltr');

    const english = createLabel('Hello!', 100, (label) => { label.direction = TextDirection.RTL; });
    expect(drawnText(english)[0].direction).toBe('rtl');
});

test('a right-to-left line wider than the node is anchored at its right edge', () => {
    const clamp = (label: Label): void => {
        label.overflow = Overflow.CLAMP;
        label.enableWrapText = false;
    };

    // Left aligned: the beginning of the text is what stays visible
    const left = createLabel('مرحبا بك', 50, (label) => {
        clamp(label);
        label.horizontalAlign = HorizontalTextAlignment.LEFT;
    });
    expect(left.textLayoutData.parsedString).toEqual(['مرحبا بك']);
    expect(drawnText(left)).toEqual([{ text: 'مرحبا بك', x: 50, textAlign: 'right', direction: 'rtl' }]);

    // Not when the direction is forced to left-to-right
    const forced = createLabel('مرحبا بك', 50, (label) => {
        clamp(label);
        label.horizontalAlign = HorizontalTextAlignment.LEFT;
        label.direction = TextDirection.LTR;
    });
    expect(drawnText(forced)).toEqual([{ text: 'مرحبا بك', x: 0, textAlign: 'left', direction: 'ltr' }]);

    // Not when the line fits in the node
    const fitting = createLabel('مرحبا', 50, (label) => {
        clamp(label);
        label.horizontalAlign = HorizontalTextAlignment.LEFT;
    });
    expect(drawnText(fitting)).toEqual([{ text: 'مرحبا', x: 0, textAlign: 'left', direction: 'rtl' }]);

    // Centered lines keep being centered
    const center = createLabel('مرحبا بك', 50, (label) => {
        clamp(label);
        label.horizontalAlign = HorizontalTextAlignment.CENTER;
    });
    expect(drawnText(center)).toEqual([{ text: 'مرحبا بك', x: 25, textAlign: 'center', direction: 'rtl' }]);
});

test('shadow and underline follow the anchor of each right-to-left line', () => {
    const label = createLabel('مرحبا بك\nبك\nالعالم', 50, (setup) => {
        setup.overflow = Overflow.CLAMP;
        setup.enableWrapText = false;
        setup.enableShadow = true;
        setup.isUnderline = true;
    });

    // The lines are drawn twice: once for all the shadows, once for the text on top of them.
    // The shadow reserves 4 px at the right of the canvas, which is where wide lines are anchored.
    const lines = [
        { text: 'مرحبا بك', x: 46, textAlign: 'right', direction: 'rtl' },
        { text: 'بك', x: 0, textAlign: 'left', direction: 'rtl' },
        { text: 'العالم', x: 46, textAlign: 'right', direction: 'rtl' },
    ];
    expect(drawnText(label)).toEqual(lines.concat(lines));

    // The underline of a line starts at its left end; the first rectangle is the background of the canvas
    expect(context(label).rects.map((rect) => [rect.x, rect.width])).toEqual([[0, 50], [-34, 80], [0, 20], [-14, 60]]);
});

test('a right-to-left label wraps at word boundaries', () => {
    const label = createLabel('هذا نص تجريبي طويل لاختبار الالتفاف', 90, (setup) => {
        setup.overflow = Overflow.RESIZE_HEIGHT;
    });

    // The space that ends the first line, which wrapping made, takes no room and is not drawn
    expect(label.textLayoutData.parsedString).toEqual(['هذا نص', 'تجريبي', 'طويل', 'لاختبار', 'الالتفاف']);
    expect(drawnText(label)).toEqual([
        { text: 'هذا نص', x: 0, textAlign: 'left', direction: 'rtl' },
        { text: 'تجريبي', x: 0, textAlign: 'left', direction: 'rtl' },
        { text: 'طويل', x: 0, textAlign: 'left', direction: 'rtl' },
        { text: 'لاختبار', x: 0, textAlign: 'left', direction: 'rtl' },
        { text: 'الالتفاف', x: 0, textAlign: 'left', direction: 'rtl' },
    ]);
});

interface ISegmentInfo {
    x: number;
    direction: TextDirection;
}

// x position and direction of the label segments of the rich text, in logical order
function segments (richText: RichText): ISegmentInfo[] {
    return (richText as any)._segments
        .map((segment: any) => ({
            x: segment.node.position.x,
            direction: (segment.comp as Label).direction,
        }));
}

test('rich text lays its segments out from the right in a right-to-left line', () => {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);

    const node = new Node('richText');
    node.addComponent(UITransform);
    scene.addChild(node);
    const richText = node.addComponent(RichText);

    // "مرحبا" (red) " بك في " (white) "العالم" (green): the first segment is the rightmost one.
    // The node is 180 wide with the anchor in its center, so its left edge is at -90.
    richText.string = '<color=#ff0000>مرحبا</color> بك في <color=#00ff00>العالم</color>';
    expect(segments(richText)).toEqual([
        { x: 40, direction: TextDirection.RTL },
        { x: -30, direction: TextDirection.RTL },
        { x: -90, direction: TextDirection.RTL },
    ]);

    // A left-to-right line is laid out from the left
    richText.string = '<color=#ff0000>Hello</color> <color=#00ff00>world</color>';
    expect(segments(richText)).toEqual([
        { x: -55, direction: TextDirection.LTR },
        { x: -5, direction: TextDirection.LTR },
        { x: 5, direction: TextDirection.LTR },
    ]);

    // The direction can be set explicitly. The text of a line that reads left to right keeps its order in a
    // right-to-left line: its letters are a run of an even level.
    richText.direction = TextDirection.RTL;
    expect(segments(richText)).toEqual([
        { x: -55, direction: TextDirection.LTR },
        { x: -5, direction: TextDirection.LTR },
        { x: 5, direction: TextDirection.LTR },
    ]);
});

test('rich text keeps the digits of a right-to-left line in their order', () => {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);

    const node = new Node('richText');
    node.addComponent(UITransform);
    scene.addChild(node);
    const richText = node.addComponent(RichText);

    // The two segments of digits are one run of an even level: "12" stays left of "34", to the left of the Arabic.
    richText.string = 'مرحبا <color=#ff0000>12</color><color=#00ff00>34</color>';
    const ordered = (richText as any)._segments
        .map((segment: any) => ({
            text: segment.comp.string as string,
            x: segment.node.position.x as number,
            width: segment.node._getUITransformComp()!.width as number,
        }))
        .sort((a: { x: number }, b: { x: number }) => a.x - b.x);
    expect(ordered.map((segment: { text: string }) => segment.text))
        .toEqual(['12', '34', 'مرحبا ']);
    expect(ordered[0].x + ordered[0].width).toBeCloseTo(ordered[1].x, 5);
    expect(ordered[1].x + ordered[1].width).toBeCloseTo(ordered[2].x, 5);
});

test('rich text splits a segment whose text reads both ways into runs', () => {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);

    const node = new Node('richText');
    node.addComponent(UITransform);
    scene.addChild(node);
    const richText = node.addComponent(RichText);

    // The Arabic and the Latin text of one style are two runs: the Latin text is drawn to the left of the Arabic.
    richText.string = '<color=#ff0000>مرحبا abc</color>';
    const segmentsOf = (): { text: string; x: number; width: number }[] => (richText as any)._segments
        .map((segment: any) => ({
            text: segment.comp.string as string,
            x: segment.node.position.x as number,
            width: segment.node._getUITransformComp()!.width as number,
        }))
        .sort((a: { x: number }, b: { x: number }) => a.x - b.x);
    const ordered = segmentsOf();
    expect(ordered.map((segment) => segment.text)).toEqual(['abc', 'مرحبا ']);
    expect(ordered[0].x + ordered[0].width).toBeCloseTo(ordered[1].x, 5);
});

const RTL_MARK = '\u200F';
const LTR_MARK = '\u200E';

// What a context that does not take the `direction` it is set to is given, the context of a native platform among
// others: the line, with a mark of its direction at its start when its first strong character reads the other way.
// On such a platform a text reads the way its first strong character does; the mark is a strong character of its own.
describe('a context that does not take the direction it is set to', () => {
    // The canvases the labels share hold contexts of the class that was current when they were made
    beforeEach(() => {
        CanvasPool.getInstance().pool.length = 0;
        contextClass = NativeContext2D;
    });

    afterEach(() => {
        CanvasPool.getInstance().pool.length = 0;
        contextClass = FakeContext2D;
    });

    test('a line whose first strong character reads the other way starts with a mark of the direction of the line', () => {
        // An Arabic paragraph that starts with an English word, made to read right to left
        expect(drawnText(createLabel('Cocos Creator كثيرا جدا', 500, (label) => { label.direction = TextDirection.RTL; })))
            .toEqual([{ text: `${RTL_MARK}Cocos Creator كثيرا جدا`, x: 0, textAlign: 'left', direction: 'rtl' }]);

        // An English paragraph that is made to read right to left
        expect(drawnText(createLabel('Hello!', 500, (label) => { label.direction = TextDirection.RTL; })))
            .toEqual([{ text: `${RTL_MARK}Hello!`, x: 0, textAlign: 'left', direction: 'rtl' }]);

        // An Arabic paragraph that is made to read left to right
        expect(drawnText(createLabel('مرحبا!', 500, (label) => { label.direction = TextDirection.LTR; })))
            .toEqual([{ text: `${LTR_MARK}مرحبا!`, x: 0, textAlign: 'left', direction: 'ltr' }]);
    });

    test('a line that reads the way its first strong character does is given as it is', () => {
        expect(drawnText(createLabel('مرحبا!', 100))).toEqual([{ text: 'مرحبا!', x: 0, textAlign: 'left', direction: 'rtl' }]);

        // An English paragraph stays left to right even when it ends with Arabic
        expect(drawnText(createLabel('I love Cocos Creator كثيرا', 500)))
            .toEqual([{ text: 'I love Cocos Creator كثيرا', x: 0, textAlign: 'left', direction: 'ltr' }]);

        // A line without a strong character reads left to right there, as it is laid out here
        expect(drawnText(createLabel('12345!', 100))).toEqual([{ text: '12345!', x: 0, textAlign: 'left', direction: 'ltr' }]);

        // A paragraph that starts with an English word is laid out left to right, whatever follows
        expect(drawnText(createLabel('Cocos Creator كثيرا جدا', 500)))
            .toEqual([{ text: 'Cocos Creator كثيرا جدا', x: 0, textAlign: 'left', direction: 'ltr' }]);
    });

    test('a line without a strong character takes the direction it is made to read in', () => {
        expect(drawnText(createLabel('12345!', 500, (label) => { label.direction = TextDirection.RTL; })))
            .toEqual([{ text: `${RTL_MARK}12345!`, x: 0, textAlign: 'left', direction: 'rtl' }]);
    });

    test('every line of wrapped text is given its own mark', () => {
        // 12 characters fit in a line
        const label = createLabel('مرحبا بك في العالم Cocos Creator', 120, (setup) => {
            setup.overflow = Overflow.RESIZE_HEIGHT;
        });

        expect(label.textLayoutData.parsedString).toEqual(['مرحبا بك في', 'العالم Cocos', 'Creator']);
        expect(drawnText(label)).toEqual([
            { text: 'مرحبا بك في', x: 0, textAlign: 'left', direction: 'rtl' },
            { text: 'العالم Cocos', x: 0, textAlign: 'left', direction: 'rtl' },
            { text: `${RTL_MARK}Creator`, x: 0, textAlign: 'left', direction: 'rtl' },
        ]);
    });

    test('the shadow, the outline, the text and the underline are given the same text', () => {
        const label = createLabel('Hello!', 500, (setup) => {
            setup.direction = TextDirection.RTL;
            setup.enableShadow = true;
            setup.enableOutline = true;
            setup.isUnderline = true;
        });
        const text = `${RTL_MARK}Hello!`;

        // The same x for the three of them; the y is that of the line
        const drawn = drawnText(label);
        expect(drawn.map((line) => line.text)).toEqual([text, text, text]);
        expect(drawn.every((line) => line.x === drawn[0].x)).toBe(true);
        // The rectangle after the one of the background is the underline, as wide as the text it is given
        expect(context(label).rects[1].width).toBe(context(label).measureText(text).width);
    });

    test('each rich text run uses its own resolved direction on a fallback canvas', () => {
        const scene = new Scene('test');
        director.runSceneImmediate(scene);
        // The scene that ends here gives the canvases of its labels back to the pool; they hold contexts of the
        // kind that was made before
        CanvasPool.getInstance().pool.length = 0;

        const node = new Node('richText');
        node.addComponent(UITransform);
        scene.addChild(node);
        const richText = node.addComponent(RichText);

        // The last line every segment label has drawn
        const drawnSegments = (): string[] => (richText as any)._segments.map((segment: any) => {
            const label = segment.comp as Label;
            label.updateRenderData(true);

            return drawnText(label).slice(-1)[0].text;
        });

        richText.direction = TextDirection.RTL;
        richText.string = '<color=#00ff00>Cocos Creator</color> كثيرا';
        expect(drawnSegments()).toEqual(['Cocos Creator', ' كثيرا']);

        richText.direction = TextDirection.LTR;
        richText.string = '<color=#ff0000>مرحبا</color> Cocos';
        expect(drawnSegments()).toEqual(['مرحبا', ' Cocos']);
    });
});

// The context of a native platform whose canvas takes the direction it is told: the adapter keeps `direction` as a
// property of its own, and the engine tells the native canvas behind the context directly. The native canvas takes the
// direction through a property that is only written and tells the direction in effect when it is asked.
class NativeContext2DTakingDirection extends Context2D {
    public direction = 'ltr';
    // the directions the native canvas was told when a text was measured and when one was drawn
    public readonly measuredIn: string[] = [];
    public readonly drawnIn: string[] = [];
    public _nativeObj = {
        // the direction the native canvas was told last
        effective: 'inherit',
        set direction (direction: string) {
            this.effective = direction;
        },
        getTextDirection (): string {
            return this.effective;
        },
    };

    public measureText (text: string): { width: number } {
        this.measuredIn.push(this._nativeObj.effective);

        return super.measureText(text);
    }

    public fillText (text: string, x: number): void {
        this.drawnIn.push(this._nativeObj.effective);
        super.fillText(text, x);
    }
}

// The context of a native platform whose canvas takes no direction, whatever it is told, as the canvas of Linux does
class NativeContext2DTakingNoDirection extends Context2D {
    public direction = 'ltr';
    public _nativeObj = {
        set direction (_direction: string) {
            // the canvas lays a text out from its first strong character
        },
        getTextDirection (): string {
            return 'inherit';
        },
    };
}

describe('the context of a native platform', () => {
    // The canvases the labels share hold contexts of the class that was current when they were made
    beforeEach(() => {
        CanvasPool.getInstance().pool.length = 0;
        contextClass = NativeContext2DTakingDirection;
    });

    afterEach(() => {
        CanvasPool.getInstance().pool.length = 0;
        contextClass = FakeContext2D;
    });

    const nativeContext = (label: Label): NativeContext2DTakingDirection => context(label) as unknown as NativeContext2DTakingDirection;

    test('a line is laid out by the canvas in the direction it is told, so it is given without a mark', () => {
        const label = createLabel('Cocos Creator كثيرا جدا', 500, (setup) => { setup.direction = TextDirection.RTL; });

        expect(drawnText(label)).toEqual([{ text: 'Cocos Creator كثيرا جدا', x: 0, textAlign: 'left', direction: 'rtl' }]);
        expect(nativeContext(label)._nativeObj.effective).toBe('rtl');
    });

    test('every paragraph is measured and every line is drawn with the direction of its own', () => {
        // Texts that no other test measures: a width is measured once and kept
        const label = createLabel('Good day\nمساء الخير', 500);
        const { measuredIn, drawnIn } = nativeContext(label);

        expect(measuredIn.slice(0, 2)).toEqual(['ltr', 'rtl']);
        expect(drawnIn).toEqual(['ltr', 'rtl']);
        expect(drawnText(label).map((line) => line.direction)).toEqual(['ltr', 'rtl']);
    });

    test('a canvas that takes no direction keeps the mark at the start of the line', () => {
        contextClass = NativeContext2DTakingNoDirection;

        expect(drawnText(createLabel('Cocos Creator كثيرا جدا', 500, (setup) => { setup.direction = TextDirection.RTL; })))
            .toEqual([{ text: `${RTL_MARK}Cocos Creator كثيرا جدا`, x: 0, textAlign: 'left', direction: 'rtl' }]);
    });

    test('a canvas is given back from the pool reading left to right', () => {
        const label = createLabel('مرحبا!', 500, (setup) => { setup.direction = TextDirection.RTL; });
        const pool = CanvasPool.getInstance();
        pool.put(label.assemblerData!);

        const reused = pool.get();
        expect((reused.context as unknown as NativeContext2DTakingDirection)._nativeObj.effective).toBe('ltr');
        expect(reused.context!.direction).toBe('ltr');
    });
});
