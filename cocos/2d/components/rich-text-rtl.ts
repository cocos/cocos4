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
import { getBidiClass, getCodePointAt } from '../utils/text-characters';
import { getVisualOrder, resolveBidiLevels } from '../utils/text-bidi';
import { getSymbolAt, getSymbolLength } from '../utils/text-utils';
import { TextDirection } from './label';
import type { Label } from './label';
import type { Sprite } from './sprite';

const RICH_TEXT_CHILD = 'RICHTEXT_CHILD';

// A child of a RichText: a label segment, an image, or an empty segment.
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

// The state the bidi resolution keeps on a child of a RichText for the line it lies on. A build in which the
// rtl-text feature is left out never sets it.
export interface IRtlSegment extends ISegment {
    // the embedding level of the segment in the order of its line (UAX #9): odd reads right to left
    bidiLevel: number;
    // the label segment the segment was split from, for sharing the style margin between the pieces of one segment
    styleRunId: number;
    // the room the style takes on the left and the right of the text
    paddingLeft: number;
    paddingRight: number;
    // the room the segment takes on its line: the style margin shared with the other pieces of its run is left out
    advanceWidth?: number;
    // where the node starts, relative to the ink of the segment: the left margin shared with the piece before is left out
    visualOffsetX?: number;
}

// What the RichText does for the bidi resolution of its segments
export interface IRichTextBidiHost {
    // gives a label segment another text, and applies its style again to it
    _bidiSetLabelText (segment: IRtlSegment, text: string, level: number): void;
    // adds a label segment next to `segment`, with the same style and in the same line, and returns it
    _bidiSplitLabelSegment (segment: IRtlSegment, text: string, level: number): IRtlSegment;
}

// The isolate depth left open by the segments of a line scanned so far.
export interface ILineDirectionState {
    isolateLevel: number;
}

// The direction a line of a RichText takes from a segment of it: the direction the line already has, or, when it
// is left to the text, the direction of the first strong character of the segment. AUTO when it has none.
// `state` carries the isolates left open by the segments before it, so that content inside an isolate does not
// decide the direction of the line.
export function resolveLineDirection (current: TextDirection, text: string, state?: ILineDirectionState): TextDirection {
    if (current !== TextDirection.AUTO) {
        return current;
    }

    let isolateLevel = state ? state.isolateLevel : 0;
    for (let i = 0; i < text.length;) {
        const codePoint = getCodePointAt(text, i);
        i += codePoint > 0xFFFF ? 2 : 1;
        if (codePoint >= 0x2066 && codePoint <= 0x2068) {
            isolateLevel++;
        } else if (codePoint === 0x2069) {
            if (isolateLevel > 0) {
                isolateLevel--;
            }
        } else if (isolateLevel === 0) {
            const charClass = getBidiClass(codePoint);
            if (charClass === 'R' || charClass === 'AL') {
                if (state) {
                    state.isolateLevel = isolateLevel;
                }
                return TextDirection.RTL;
            }
            if (charClass === 'L') {
                if (state) {
                    state.isolateLevel = isolateLevel;
                }
                return TextDirection.LTR;
            }
        }
    }
    if (state) {
        state.isolateLevel = isolateLevel;
    }

    return TextDirection.AUTO;
}

// Whether a text holds a character whose direction may change the order of a line
function needsBidiText (text: string): boolean {
    for (let i = 0; i < text.length;) {
        const codePoint = getCodePointAt(text, i);
        i += codePoint > 0xFFFF ? 2 : 1;
        const charClass = getBidiClass(codePoint);
        if (charClass === 'R' || charClass === 'AL' || charClass === 'AN'
            || (codePoint >= 0x202A && codePoint <= 0x202E) || (codePoint >= 0x2066 && codePoint <= 0x2069)) {
            return true;
        }
    }

    return false;
}

// Splits the label segments of every line where the bidi levels of their symbols change, so that each segment is
// one run of one level in the order of its line, and records the level of each segment. Returns the width of the
// label, which may change when a segment is split.
export function resolveSegmentsBidi (
    segments: IRtlSegment[],
    linesRtl: boolean[],
    lineWidths: number[],
    maxWidth: number,
    labelWidth: number,
    host: IRichTextBidiHost,
): number {
    let lineStart = 0;
    while (lineStart < segments.length) {
        const line = segments[lineStart].lineCount;
        let lineEnd = lineStart;
        while (lineEnd < segments.length && segments[lineEnd].lineCount === line) {
            lineEnd++;
        }

        const lineSegments = segments.slice(lineStart, lineEnd);
        const isRtl = linesRtl[line - 1] === true;
        if (!isRtl) {
            let needsBidi = false;
            for (const segment of lineSegments) {
                if (segment.type === RICH_TEXT_CHILD && needsBidiText((segment.comp as Label).string)) {
                    needsBidi = true;
                    break;
                }
            }
            if (!needsBidi) {
                for (const segment of lineSegments) {
                    segment.bidiLevel = 0;
                }
                lineStart = lineEnd;
                continue;
            }
        }

        const units: string[] = [];
        const ranges: { from: number; to: number }[] = [];
        for (const segment of lineSegments) {
            const from = units.length;
            if (segment.type === RICH_TEXT_CHILD) {
                const text = (segment.comp as Label).string;
                const count = getSymbolLength(text);
                for (let i = 0; i < count; i++) {
                    units.push(getSymbolAt(text, i));
                }
            } else {
                // an image takes part in the order of the line as an object
                units.push('\uFFFC');
            }
            ranges.push({ from, to: units.length });
        }

        const levels = resolveBidiLevels(units, isRtl);
        const replacement: IRtlSegment[] = [];
        let changed = false;
        for (let s = 0; s < lineSegments.length; s++) {
            const segment = lineSegments[s];
            const range = ranges[s];
            if (segment.type !== RICH_TEXT_CHILD) {
                segment.bidiLevel = levels[range.from] ?? 0;
                replacement.push(segment);
                continue;
            }

            const pieces: { text: string; level: number }[] = [];
            let text = '';
            let level = -1;
            for (let u = range.from; u < range.to; u++) {
                const unitLevel = levels[u] ?? 0;
                if (unitLevel !== level) {
                    if (text !== '') {
                        pieces.push({ text, level });
                    }
                    text = units[u];
                    level = unitLevel;
                } else {
                    text += units[u];
                }
            }
            if (text !== '') {
                pieces.push({ text, level });
            }
            if (pieces.length <= 1) {
                segment.bidiLevel = pieces.length === 1 ? pieces[0].level : 0;
                const label = segment.comp as Label;
                const direction = segment.bidiLevel % 2 ? TextDirection.RTL : TextDirection.LTR;
                if (label.direction !== direction) {
                    label.direction = direction;
                    label.updateRenderData(true);
                    changed = true;
                }
                replacement.push(segment);
                continue;
            }

            changed = true;
            for (let p = 0; p < pieces.length; p++) {
                const piece = pieces[p];
                if (p === 0) {
                    host._bidiSetLabelText(segment, piece.text, piece.level);
                    segment.bidiLevel = piece.level;
                    replacement.push(segment);
                } else {
                    const pieceSegment = host._bidiSplitLabelSegment(segment, piece.text, piece.level);
                    pieceSegment.bidiLevel = piece.level;
                    replacement.push(pieceSegment);
                }
            }
        }

        if (changed) {
            segments.splice(lineStart, lineEnd - lineStart, ...replacement);
            const levels = replacement.map((segment) => segment.bidiLevel);
            const order = getVisualOrder(levels);
            const firstOfRun = new Map<number, number>();
            const lastOfRun = new Map<number, number>();
            for (let k = 0; k < order.length; k++) {
                const segment = replacement[order[k]];
                if (segment.type === RICH_TEXT_CHILD) {
                    if (!firstOfRun.has(segment.styleRunId)) {
                        firstOfRun.set(segment.styleRunId, k);
                    }
                    lastOfRun.set(segment.styleRunId, k);
                }
            }
            let width = 0;
            for (let k = 0; k < order.length; k++) {
                const segment = replacement[order[k]];
                const nodeWidth = segment.node._getUITransformComp()!.width;
                if (segment.type === RICH_TEXT_CHILD) {
                    // One label segment split into the runs of its text: the pieces share the margin of the style, so
                    // that its left margin and its right margin are taken once, even when other runs lie between them.
                    const first = firstOfRun.get(segment.styleRunId) === k;
                    const last = lastOfRun.get(segment.styleRunId) === k;
                    const leading = first ? segment.paddingLeft : 0;
                    const trailing = last ? segment.paddingRight : 0;
                    segment.visualOffsetX = leading - segment.paddingLeft;
                    segment.advanceWidth = nodeWidth - segment.paddingLeft - segment.paddingRight + leading + trailing;
                } else {
                    segment.visualOffsetX = 0;
                    segment.advanceWidth = nodeWidth;
                }
                width += segment.advanceWidth;
            }
            lineWidths[line - 1] = width;
            if (maxWidth <= 0) {
                labelWidth = lineWidths.reduce((max, value) => Math.max(max, value), 0);
            }
        }

        lineStart += replacement.length;
    }

    return labelWidth;
}

// The place of every segment in its line, from the left: the segments are ordered by their bidi levels, the ones of
// an odd level from the right of the line (UAX #9, rule L2).
export function getSegmentVisualX (segments: IRtlSegment[]): number[] {
    const visualX = new Array<number>(segments.length).fill(0);
    for (let start = 0; start < segments.length;) {
        const lineCount = segments[start].lineCount;
        let end = start;
        while (end < segments.length && segments[end].lineCount === lineCount) {
            end++;
        }

        const levels = new Array<number>(end - start);
        for (let i = start; i < end; i++) {
            levels[i - start] = segments[i].bidiLevel;
        }
        const order = getVisualOrder(levels);
        let x = 0;
        for (let k = 0; k < order.length; k++) {
            const index = start + order[k];
            const segment = segments[index];
            visualX[index] = x + (segment.visualOffsetX ?? 0);
            x += segment.advanceWidth !== undefined ? segment.advanceWidth : segment.node._getUITransformComp()!.width;
        }
        start = end;
    }

    return visualX;
}
