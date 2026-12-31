import { drawBitmap } from '../../../cocos/2d/assembler/label/rtl/layout';

test('OpenHarmony shapes the full line for each color and crops only the copied pixels', () => {
    const native = { direction: 'inherit', getTextDirection() { return this.direction; } };
    const ctx = {
        _nativeObj: native,
        measureText: (text: string) => ({ width: text.length * 10 }),
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: jest.fn(),
    };
    const canvas = { _data: {}, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const pen = { _nativeObj: native, fillStyle: '', clearRect() {}, fillText: jest.fn(), fillRect: jest.fn() };
    const widths: number[] = [];
    const view = {
        width: 0, height: 0,
        getContext: () => pen,
        get _data() {
            widths.push(this.width);
            const data = new Uint8ClampedArray(this.width * this.height * 4);
            // Encode the color and source x so a shifted or uncropped copy is visible.
            for (let x = 0; x < this.width; ++x) data.set([pen.fillStyle === '#f00' ? 255 : 0, x, 0, 255], x * 4);
            return { data };
        },
    };
    const create = jest.spyOn(document, 'createElement').mockReturnValue(view as unknown as HTMLCanvasElement);
    try {
        const result = drawBitmap(canvas, '<u><color=#f00>AB</color> CD<color=#f00>EF</color></u>', {
            fontFamily: 'Arial', fontSize: 20, lineHeight: 30, rich: true, align: 0, color: '#fff',
        }, 1, 4096);
        expect(result.degraded).toBe(false);
        expect(widths).toEqual([74, 74]);
        expect(pen.fillText.mock.calls).toEqual([['AB CDEF', 2, 17], ['AB CDEF', 2, 17]]);
        expect(pen.fillRect.mock.calls).toEqual([[2, 27, 20, 1], [52, 27, 20, 1], [22, 27, 30, 1]]);
        const pixels: Uint8ClampedArray = ctx.putImageData.mock.calls[0][0].data;
        for (const x of [0, 21, 22, 51, 52, 73]) {
            expect([...pixels.slice(4 * x, 4 * x + 4)]).toEqual([x < 22 || x >= 52 ? 255 : 0, x, 0, 255]);
        }
    } finally {
        create.mockRestore();
    }
});
