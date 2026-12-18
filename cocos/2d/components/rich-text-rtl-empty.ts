/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated engine source code (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/
import type { Node } from '../../scene-graph';
import type { Label, TextDirection } from './label';
import type { Sprite } from './sprite';

// The layout of the children of a RichText for a build in which the rtl-text feature is left out: it takes the place
// of `rich-text-rtl.ts` then (`cc.config.json`), so it has to export the same names with the same signatures, which a
// test puts to the proof. Every line holds its segments in the order they were written, from the left.

export interface ISegment {
    node: Node;
    comp: Label | Sprite | null;
    lineCount: number;
    styleIndex: number;
    imageOffset: string;
    clickParam: string;
    clickHandler: string;
    type: string;
}

// The state the bidi resolution keeps on a child of a RichText; the feature that would set it is left out of the
// build, so the layout never reads it.
export interface IRtlSegment extends ISegment {
    bidiLevel: number;
    styleRunId: number;
    paddingLeft: number;
    paddingRight: number;
    advanceWidth?: number;
    visualOffsetX?: number;
}

export interface IRichTextBidiHost {
    _bidiSetLabelText (segment: IRtlSegment, text: string, level: number): void;
    _bidiSplitLabelSegment (segment: IRtlSegment, text: string, level: number): IRtlSegment;
}

export interface ILineDirectionState {
    isolateLevel: number;
}

export function resolveLineDirection (current: TextDirection, text: string, state?: ILineDirectionState): TextDirection {
    return current;
}

export function resolveSegmentsBidi (
    segments: IRtlSegment[],
    linesRtl: boolean[],
    lineWidths: number[],
    maxWidth: number,
    labelWidth: number,
    host: IRichTextBidiHost,
): number {
    return labelWidth;
}

export function getSegmentVisualX (segments: IRtlSegment[]): number[] {
    const visualX = new Array<number>(segments.length).fill(0);
    for (let start = 0; start < segments.length;) {
        const lineCount = segments[start].lineCount;
        let end = start;
        while (end < segments.length && segments[end].lineCount === lineCount) {
            end++;
        }

        let x = 0;
        for (let i = start; i < end; i++) {
            visualX[i] = x;
            x += segments[i].node._getUITransformComp()!.width;
        }
        start = end;
    }

    return visualX;
}
