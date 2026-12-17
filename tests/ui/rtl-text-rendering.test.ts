import { offAndOn } from './rtl-feature-switch';
import { UITransform } from '../../cocos/2d';
import { Label } from '../../cocos/2d/components';
import { RichText } from '../../cocos/2d/components/rich-text';
import { LetterAtlas, LetterRenderTexture } from '../../cocos/2d/assembler/label/font-utils';
import { safeMeasureText } from '../../cocos/2d/utils/text-utils';
import { setContextDirection } from '../../cocos/2d/utils/text-direction';
import { director, DirectorEvent } from '../../cocos/game/director';
import { EventTouch } from '../../cocos/input/types/event/event-touch';
import { Node, Scene } from '../../exports/base';
import { installCharLayoutEnv } from './char-layout-harness';

test('measurements are reused only within the same canvas direction', () => {
    const measureText = jest.fn(() => ({ width: context.direction === 'rtl' ? 35.55 : 31.11 }));
    const context = { font: '40px Arial', direction: 'ltr', measureText } as unknown as CanvasRenderingContext2D;
    const widths = (['ltr', 'rtl', 'ltr'] as const).map((direction) => {
        setContextDirection(context, direction);
        return safeMeasureText(context, 'T.');
    });
    expect(widths).toEqual([31.11, 35.55, 31.11]);
    expect(measureText).toHaveBeenCalledTimes(2);
});

test('a word that cannot fit on a new atlas row leaves space for its glyphs on the current row', () => {
    const atlas = new LetterAtlas(64, 64);
    const draw = jest.spyOn(atlas.getTexture() as LetterRenderTexture, 'drawTextureAt').mockImplementation(() => {});
    const insert = (width: number, height: number) => atlas.insertLetterTexture({
        image: { width, height }, width, height, hash: `${width}x${height}`, offsetY: 0,
    } as Parameters<LetterAtlas['insertLetterTexture']>[0]);
    try {
        expect(insert(40, 40)).not.toBeNull();
        expect(insert(30, 30)).toBeNull();
        expect(insert(10, 30)).not.toBeNull();
        expect(draw).toHaveBeenCalledTimes(2);
        expect(draw).toHaveBeenLastCalledWith(expect.anything(), 40, 0);
    } finally {
        director.off(DirectorEvent.BEFORE_SCENE_LAUNCH, atlas.beforeSceneLoad, atlas);
        draw.mockRestore();
        atlas.destroy();
    }
});

function createRichText () {
    const scene = new Scene('test');
    director.runSceneImmediate(scene);
    const node = new Node('text');
    scene.addChild(node);
    node.addComponent(UITransform);
    const rich = node.addComponent(RichText);
    const ping = jest.fn();
    Object.assign(rich, { ping });
    return { rich, ping };
}

describe('RichText touch handling', () => {
    beforeAll(installCharLayoutEnv);

    test('distinct links with the same handler still receive their own parameters', () => {
        const { rich, ping } = createRichText();
        rich.string = '<on click="ping" param="a">مرحبا abc</on><on click="ping" param="b">next</on>';
        jest.spyOn(rich as any, '_containsTouchLocation').mockReturnValue(true);
        (rich as any)._onTouchEnded({ touch: { getUILocation: () => ({ x: 0, y: 0 }) } });
        expect(ping.mock.calls.map((call) => call[1])).toEqual(['a', 'b']);
    });

    test.each([Label.CacheMode.NONE, Label.CacheMode.CHAR])('one callback per touch on shared outline padding in mode %i', (mode) => {
        const counts = offAndOn(() => {
            const { rich, ping } = createRichText();
            rich.cacheMode = mode;
            rich.fontSize = 40;
            rich.string = '<outline color=#ff0000 width=3><on click="ping">مرحبا abc</on></outline>';
            const boxes = rich.node.children.map((child) => child.getComponent(UITransform)!.getBoundingBoxToWorld());
            const left = Math.max(...boxes.map((box) => box.xMin));
            const right = Math.min(...boxes.map((box) => box.xMax));
            expect(left).toBeLessThan(right);
            const point = { x: (left + right) / 2, y: (boxes[0].yMin + boxes[0].yMax) / 2 };
            for (let i = 0; i < 2; i++) {
                (rich as any)._onTouchEnded({ touch: { getUILocation: () => point } });
            }
            return [boxes.length, ping.mock.calls.length];
        });
        expect(counts).toEqual([[1, 2], [2, 2]]);
    });

    function clickOverlap (rich: any): void {
        const boxes = rich._segments.map((seg: any) => seg.node.getComponent(UITransform)!.getBoundingBoxToWorld());
        const left = Math.max(...boxes.map((box: any) => box.xMin));
        const right = Math.min(...boxes.map((box: any) => box.xMax));
        const bottom = Math.max(...boxes.map((box: any) => box.yMin));
        const top = Math.min(...boxes.map((box: any) => box.yMax));
        expect(left).toBeLessThan(right);
        expect(bottom).toBeLessThan(top);
        rich._onTouchEnded({ touch: { getUILocation: () => ({ x: (left + right) / 2, y: (bottom + top) / 2 }) } });
    }

    test.each([Label.CacheMode.NONE, Label.CacheMode.CHAR])(
        'a click callback that changes the text does not run the new link in mode %i',
        (mode) => {
            const outcomes = offAndOn(() => {
                const { rich } = createRichText();
                const calls: string[] = [];
                rich.cacheMode = mode;
                rich.fontSize = 40;
                const label = (handler: string, word: string): string =>
                    `<outline color=#ff0000 width=3><on click="${handler}">مرحبا ${word}</on></outline>`;
                rich.string = label('ping', 'abc');
                Object.assign(rich, {
                    ping: () => {
                        calls.push('ping');
                        rich.string = label('pong', 'xyz');
                    },
                    pong: () => calls.push('pong'),
                });
                clickOverlap(rich);
                return calls;
            });
            expect(outcomes).toEqual([['ping'], ['ping']]);
        },
    );

    test.each([false, true])('event propagation is stopped after the handlers (reset=%s)', (reset) => {
        const outcomes = offAndOn(() => {
            const { rich } = createRichText();
            rich.cacheMode = Label.CacheMode.NONE;
            rich.fontSize = 40;
            rich.string = '<on click="ping">ABC</on>';
            const seen: (boolean | string)[] = [];
            const type = Node.EventType.TOUCH_END;
            rich.node.parent!.on(type, () => seen.push('parent'));
            Object.assign(rich, {
                ping: (event: EventTouch) => {
                    seen.push(event.isStopped());
                    if (reset) {
                        event.propagationStopped = false;
                    }
                },
            });
            const event = new EventTouch([], true, type);
            const box = (rich as any)._segments[0].node.getComponent(UITransform)!.getBoundingBoxToWorld();
            event.touch = {
                getUILocation: () => ({ x: (box.xMin + box.xMax) / 2, y: (box.yMin + box.yMax) / 2 }),
            } as any;
            rich.node.dispatchEvent(event);
            return [seen, event.isStopped()];
        });
        expect(outcomes).toEqual([[[false], true], [[false], true]]);
    });
});

describe('RichText measurement reuse', () => {
    beforeAll(installCharLayoutEnv);

    test('a reused label measures with the current line direction', () => {
        const get = HTMLCanvasElement.prototype.getContext as jest.Mock;
        const implementation = get.getMockImplementation();
        try {
            get.mockImplementation(function (this: HTMLCanvasElement, ...args: unknown[]) {
                const context = implementation!.apply(this, args);
                context.measureText = (text: string) => {
                    const width = text === 'T.' ? (context.direction === 'rtl' ? 35.55 : 31.11)
                        : text === 'T' ? 24.43 : text === '.' ? 11.11 : [...text].length * 10;
                    return { width };
                };
                return context;
            });
            const outcomes = offAndOn(() => {
                const { rich } = createRichText();
                rich.cacheMode = Label.CacheMode.NONE;
                rich.fontSize = 40;
                rich.maxWidth = 33;
                rich.fontFamily = 'Arial Wrap';
                rich.string = '';
                return ['T.', 'م', 'T.', 'a', 'T.', 'م', 'T.'].map((text) => {
                    rich.string = text;
                    return (rich as any)._lineCount;
                });
            });
            expect(outcomes).toEqual([
                [1, 1, 1, 1, 1, 1, 1],
                [1, 1, 1, 1, 1, 1, 1],
            ]);
        } finally {
            get.mockImplementation(implementation);
        }
    });

    test('a soft wrap measures the next line with its own direction', () => {
        const get = HTMLCanvasElement.prototype.getContext as jest.Mock;
        const implementation = get.getMockImplementation();
        try {
            get.mockImplementation(function (this: HTMLCanvasElement, ...args: unknown[]) {
                const context = implementation!.apply(this, args);
                context.measureText = (text: string) => {
                    const width = text === 'T.' ? (context.direction === 'rtl' ? 35.546875 : 31.11328125)
                        : text === 'T' ? 24.43359375 : text === '.' ? 11.11328125
                            : text === 'م' ? 13.515625 : [...text].length * 10;
                    return { width };
                };
                return context;
            });
            const outcomes = offAndOn(() => {
                const { rich } = createRichText();
                rich.cacheMode = Label.CacheMode.NONE;
                rich.fontSize = 40;
                rich.maxWidth = 33;
                rich.fontFamily = 'Arial';
                rich.string = '';
                rich.string = 'م<color=#ff0000>T.</color>';
                return [(rich as any)._lineCount, ...(rich as any)._segments.map((seg: any) => seg.comp.string)];
            });
            expect(outcomes).toEqual([
                [2, 'م', 'T.'],
                [2, 'م', 'T.'],
            ]);
        } finally {
            get.mockImplementation(implementation);
        }
    });
});
