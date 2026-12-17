/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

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

import {
    BidiClass,
    getBidiClass,
    getCodePointAt,
    getFirstStrongDirection,
    getMirroredCodePoint,
    isOpeningBracket,
} from './text-characters';

/**
 * @engineInternal
*/
// The class of a unit of a line: the class of its first character, as a unit is a single character or a word
// whose characters share a class.
export function getUnitBidiClass (unit: string): BidiClass {
    return unit.length > 0 ? getBidiClass(getCodePointAt(unit, 0)) : '';
}

/**
 * @engineInternal
*/
// Whether a line holds a unit that reads right to left, or an explicit direction control that changes the order
// of the units of the line. A line without one keeps the order of its units.
export function hasRightToLeftUnit (units: string[]): boolean {
    for (const unit of units) {
        if (unit.length > 0) {
            const codePoint = getCodePointAt(unit, 0);
            const type = getBidiClass(codePoint);
            if (type === 'R' || type === 'AL' || type === 'AN' || isExplicitDirectionCode(codePoint)) {
                return true;
            }
        }
    }

    return false;
}

// The strong types between two positions, numbers counting as right-to-left.
function scanStrongTypes (types: string[], from: number, to: number): { left: boolean; right: boolean } {
    const found = { left: false, right: false };
    for (let i = from; i < to; i++) {
        const type = types[i];
        if (type === 'L') {
            found.left = true;
        } else if (type === 'R' || type === 'EN' || type === 'AN') {
            found.right = true;
        }
    }

    return found;
}

// A format character that takes no part in the order of a line (the bidi class BN): a zero width space or joiner,
// a soft hyphen, a byte order mark.
function isBoundaryFormat (codePoint: number): boolean {
    return codePoint === 0x00AD || codePoint === 0x180E || (codePoint >= 0x200B && codePoint <= 0x200D)
        || (codePoint >= 0x2060 && codePoint <= 0x2064) || (codePoint >= 0x206A && codePoint <= 0x206F)
        || codePoint === 0xFEFF || codePoint === 0xE0001 || (codePoint >= 0xE0020 && codePoint <= 0xE007F);
}

// LRE, RLE, LRO, RLO, PDF, LRI, RLI, FSI or PDI.
function isExplicitDirectionCode (codePoint: number): boolean {
    return (codePoint >= 0x202A && codePoint <= 0x202E) || (codePoint >= 0x2066 && codePoint <= 0x2069);
}

/**
 * @engineInternal
*/
// The embedding level of each unit of a line (UAX #9): odd for the units that read right to left, even for the others.
// `units` are the units of the line and `isRtl` the direction of the paragraph. A unit is a single character, or a word
// whose characters share a class.
// An embedding, an override or an isolate starts with its LRE, RLE, LRO, RLO, LRI, RLI or FSI and ends with the PDF or
// PDI that matches it, or with the end of the line when nothing does. The content of an isolate is resolved on its
// own, and so is every run of one embedding level, as a browser lays it out.
export function resolveBidiLevels (units: string[], isRtl: boolean): number[] {
    const length = units.length;
    const paragraphLevel = isRtl ? 1 : 0;

    // the code point of each unit and the class it starts with; whitespace and separators count as neutral here
    const codePoints = new Array<number>(length);
    const types = new Array<string>(length);
    for (let i = 0; i < length; i++) {
        const codePoint = getCodePointAt(units[i], 0);
        const charClass = getBidiClass(codePoint);
        codePoints[i] = codePoint;
        types[i] = charClass === '' || charClass === 'WS' || charClass === 'S' ? 'N' : charClass;
    }

    // X1 to X8: the embedding level of each unit, and the override in effect on it. An embedding, an override or an
    // isolate starts at the least level above the one in effect that has its direction, 125 at the most. A PDI ends
    // the isolate started last, a PDF the embedding or the override started last.
    const embeddings = new Array<number>(length);
    const starts = new Array<number>(length);          // the level an embedding, an override or an isolate starts at
    const removed = new Array<boolean>(length);        // the units X9 takes out of the line
    const overridden = new Array<boolean>(length);     // the units an override gives its type to
    let embedding = paragraphLevel;
    let override = '';
    const open: { embedding: number; override: string; isolate: boolean }[] = [];
    for (let i = 0; i < length; i++) {
        const codePoint = codePoints[i];
        const isolate = codePoint >= 0x2066 && codePoint <= 0x2068;
        if (isolate || (codePoint >= 0x202A && codePoint <= 0x202E && codePoint !== 0x202C)) {
            embeddings[i] = embedding;
            removed[i] = !isolate;
            if (embedding > 123) {
                continue;
            }

            const rightToLeft = codePoint === 0x202B || codePoint === 0x202E || codePoint === 0x2067
                || (codePoint === 0x2068 && readsRightToLeft(units, i));
            embedding += ((embedding & 1) === 1) === rightToLeft ? 2 : 1;
            override = codePoint === 0x202E ? 'R' : codePoint === 0x202D ? 'L' : '';
            open.push({ embedding, override, isolate });
            starts[i] = embedding;
        } else if (codePoint === 0x202C || codePoint === 0x2069) {
            let last = open.length - 1;
            while (last >= 0 && open[last].isolate !== (codePoint === 0x2069)) {
                last--;
            }

            if (last >= 0) {
                open.length = last;
                embedding = last > 0 ? open[last - 1].embedding : paragraphLevel;
                override = last > 0 ? open[last - 1].override : '';
            }

            // a PDI is at the level it returns to; a PDF is taken out of the line
            embeddings[i] = embedding;
            removed[i] = codePoint === 0x202C;
        } else {
            embeddings[i] = embedding;
            // X9 takes a format character (bidi class BN) out of the line as well: it is no neutral between the units
            // around it, and so does not part two numbers or two words of one level
            if (isBoundaryFormat(codePoint)) {
                removed[i] = true;
            } else if (override !== '') {
                types[i] = override;
                overridden[i] = true;
            }
        }
    }

    // BD13: the sequences the units are resolved in: the units of the line outside the isolates, and the content of every
    // isolate on its own. An isolate initiator and its PDI belong to the sequence around the isolate. `level` is the
    // embedding level a sequence starts at, that of the paragraph or the one its isolate initiator starts; `outer` the
    // level behind the sequence.
    const sequences: { units: number[]; level: number; outer: number }[] = [];
    const pending: number[][] = [[]];
    const startLevels: number[] = [paragraphLevel];
    const outerLevels: number[] = [paragraphLevel];
    for (let i = 0; i < length; i++) {
        const codePoint = codePoints[i];
        if (codePoint === 0x2069 && pending.length > 1) {
            sequences.push({ units: pending.pop() as number[], level: startLevels.pop() as number, outer: outerLevels.pop() as number });
        }

        if (!removed[i]) {
            pending[pending.length - 1].push(i);
        }

        if (codePoint >= 0x2066 && codePoint <= 0x2068 && starts[i] !== undefined) {
            pending.push([]);
            startLevels.push(starts[i]);
            outerLevels.push(embeddings[i]);
        }
    }

    for (let k = pending.length - 1; k >= 0; k--) {
        sequences.push({ units: pending[k], level: startLevels[k], outer: outerLevels[k] });
    }

    for (const sequence of sequences) {
        // X10: the units next to each other of one embedding level are resolved as a sequence of their own: neither a
        // weak type nor a neutral looks past the embedding or the override that starts or ends next to it, as in a
        // browser. Such a run starts and ends in the direction of the higher of the levels on its two sides.
        const members = sequence.units;
        for (let start = 0; start < members.length;) {
            const level = embeddings[members[start]];
            let end = start + 1;
            while (end < members.length && embeddings[members[end]] === level
                && overridden[members[end]] === overridden[members[start]]) {
                end++;
            }

            if (!overridden[members[start]]) {
                const before = start > 0 ? embeddings[members[start - 1]] : sequence.outer;
                const after = end < members.length ? embeddings[members[end]] : sequence.outer;
                const run = members.slice(start, end);
                const resolved = resolveTypes(
                    run.map((index) => codePoints[index]),
                    run.map((index) => types[index]),
                    level,
                    before > level ? before : level,
                    after > level ? after : level,
                );
                run.forEach((index, k) => {
                    types[index] = resolved[k];
                });
            }

            start = end;
        }
    }

    // I1, I2: the units of an embedding level that reads the way they do keep the level, the others go up
    const levels = new Array<number>(length).fill(paragraphLevel);
    for (let i = 0; i < length; i++) {
        if (!removed[i]) {
            levels[i] = (embeddings[i] & 1) === 1
                ? (types[i] === 'R' ? embeddings[i] : embeddings[i] + 1)
                : (types[i] === 'L' ? embeddings[i] : types[i] === 'R' ? embeddings[i] + 1 : embeddings[i] + 2);
        }
    }

    // X9: a unit that was taken out of the line goes with the unit after it, so that it does not split or join what is
    // reversed; at the end of the line it goes with the unit before it.
    let after = paragraphLevel;
    let followed = false;
    for (let i = length - 1; i >= 0; i--) {
        if (removed[i]) {
            levels[i] = followed ? after : -1;
        } else {
            after = levels[i];
            followed = true;
        }
    }

    let before = paragraphLevel;
    for (let i = 0; i < length; i++) {
        if (levels[i] === -1) {
            levels[i] = before;
        } else {
            before = levels[i];
        }
    }

    // L1: segment separators, and the whitespace at the end of the line or just before a segment separator, take
    // the level of the paragraph. The end of the line is behind the characters that only give a direction, an
    // isolate left unclosed included, and behind a format character, but not behind a mark that was put on a blank.
    for (let i = length - 1; i >= 0; i--) {
        const codePoint = codePoints[i];
        const charClass = getBidiClass(codePoint);
        if (charClass === 'WS' && units[i].length === (codePoint > 0xFFFF ? 2 : 1)) {
            levels[i] = paragraphLevel;
        } else if (charClass !== 'S' && !isExplicitDirectionCode(codePoint) && !isBoundaryFormat(codePoint)) {
            break;
        }
    }

    for (let i = 0; i < length; i++) {
        if (getBidiClass(codePoints[i]) === 'S') {
            levels[i] = paragraphLevel;

            // the whitespace before a segment separator goes with it
            for (let k = i - 1; k >= 0 && getBidiClass(codePoints[k]) === 'WS'; k--) {
                levels[k] = paragraphLevel;
            }
        }
    }

    return levels;
}

// Whether the isolate that starts with the FSI at `index` reads right to left: that is for the first strong character
// of its content to say (UAX #9, rules P2 and P3).
function readsRightToLeft (units: string[], index: number): boolean {
    let depth = 1;
    let content = '';
    for (let i = index + 1; i < units.length && depth > 0; i++) {
        const codePoint = getCodePointAt(units[i], 0);
        if (codePoint >= 0x2066 && codePoint <= 0x2068) {
            depth++;
        } else if (codePoint === 0x2069) {
            depth--;
            if (depth === 0) {
                break;
            }
        }

        content += units[i];
    }

    return getFirstStrongDirection(content) === 'rtl';
}

// W1 to N2 on the units of one run of an embedding level, which are resolved on their own: the type of each unit is
// decided against the units around it, against the embedding direction and against the directions the run starts and
// ends in (`start` and `end` are levels, the higher of the levels on either side of the run). Returns the types as they
// are decided.
function resolveTypes (codePoints: number[], types: string[], level: number, start: number, end: number): string[] {
    const length = codePoints.length;
    const embedding = (level & 1) === 1 ? 'R' : 'L';
    const sos = (start & 1) === 1 ? 'R' : 'L';
    const eos = (end & 1) === 1 ? 'R' : 'L';
    const opposite = embedding === 'R' ? 'L' : 'R';
    const brackets = new Array<number>(length).fill(0);       // 1 for an opening bracket, -1 for a closing one
    const marks: boolean[] = new Array(length);               // the units that were combining marks
    for (let i = 0; i < length; i++) {
        const codePoint = codePoints[i];
        marks[i] = getBidiClass(codePoint) === 'NSM';
        if (isOpeningBracket(codePoint)) {
            brackets[i] = 1;
        } else if (getMirroredCodePoint(codePoint) !== codePoint && isOpeningBracket(getMirroredCodePoint(codePoint))) {
            brackets[i] = -1;
        }
    }

    // W1: a combining mark has the class of the unit before it
    let previous = sos;
    for (let i = 0; i < length; i++) {
        if (types[i] === 'NSM') {
            types[i] = previous;
        } else {
            previous = types[i];
        }
    }

    // W2: a European number that follows an Arabic letter is an Arabic number
    for (let i = 0; i < length; i++) {
        if (types[i] !== 'EN') {
            continue;
        }

        for (let k = i - 1; k >= 0; k--) {
            const type = types[k];
            if (type === 'AL') {
                types[i] = 'AN';
                break;
            } else if (type === 'R' || type === 'L') {
                break;
            }
        }
    }

    // W3: an Arabic letter is right-to-left
    for (let i = 0; i < length; i++) {
        if (types[i] === 'AL') {
            types[i] = 'R';
        }
    }

    // W4: a separator between two numbers of the same kind belongs to them
    for (let i = 1; i < length - 1; i++) {
        const type = types[i];
        if ((type === 'ES' || type === 'CS') && types[i - 1] === 'EN' && types[i + 1] === 'EN') {
            types[i] = 'EN';
        } else if (type === 'CS' && types[i - 1] === 'AN' && types[i + 1] === 'AN') {
            types[i] = 'AN';
        }
    }

    // W5: a terminator next to a European number belongs to it
    for (let i = 1; i < length; i++) {
        if (types[i] === 'ET' && types[i - 1] === 'EN') {
            types[i] = 'EN';
        }
    }
    for (let i = length - 2; i >= 0; i--) {
        if (types[i] === 'ET' && types[i + 1] === 'EN') {
            types[i] = 'EN';
        }
    }

    // W6, W7: the other separators and terminators are neutral; a European number that follows a left-to-right
    // letter is a left-to-right unit
    let lastStrong = sos;
    for (let i = 0; i < length; i++) {
        const type = types[i];
        if (type === 'L' || type === 'R') {
            lastStrong = type;
        } else if (type === 'EN') {
            if (lastStrong === 'L') {
                types[i] = 'L';
            }
        } else if (type !== 'AN') {
            types[i] = 'N';
        }
    }

    // BD16: the pairs of brackets. A closing bracket closes the nearest opening bracket before it that is not
    // closed yet, whatever brackets were opened after that one.
    const pairs: [number, number][] = [];
    const opening: number[] = [];
    for (let i = 0; i < length; i++) {
        if (brackets[i] === 1) {
            opening.push(i);
        } else if (brackets[i] === -1) {
            const openingCodePoint = getMirroredCodePoint(codePoints[i]);
            for (let k = opening.length - 1; k >= 0; k--) {
                if (codePoints[opening[k]] === openingCodePoint) {
                    pairs.push([opening[k], i]);
                    opening.length = k;
                    break;
                }
            }
        }
    }

    pairs.sort((a, b) => a[0] - b[0]);
    // N0: the two halves of a pair of brackets take the direction of the embedding level, unless they only enclose
    // strong units of the other direction and the nearest strong unit before them goes that way too
    for (const [open, close] of pairs) {
        const inside = scanStrongTypes(types, open + 1, close);
        let type = '';
        if ((embedding === 'L' && inside.left) || (embedding === 'R' && inside.right)) {
            type = embedding;
        } else if (inside.left || inside.right) {
            // the nearest strong unit before the brackets, numbers counting as right-to-left, or the start of the
            // run when there is none
            let before = sos;
            for (let i = open - 1; i >= 0; i--) {
                if (types[i] !== 'N') {
                    before = types[i] === 'L' ? 'L' : 'R';
                    break;
                }
            }

            type = before === opposite ? opposite : embedding;
        }

        if (type === '') {
            continue;
        }

        types[open] = type;
        types[close] = type;
        for (let i = open + 1; i < length && marks[i]; i++) {
            types[i] = type;
        }
        for (let i = close + 1; i < length && marks[i]; i++) {
            types[i] = type;
        }
    }

    // N1, N2: a sequence of neutral units takes the direction of the strong units around it when it is the same on both
    // sides, and otherwise the direction of the embedding level. Numbers count as right-to-left here.
    let before = sos;
    for (let i = 0; i < length;) {
        const type = types[i];
        if (type !== 'N') {
            before = type === 'L' ? 'L' : 'R';
            i++;
            continue;
        }

        let neutralEnd = i;
        while (neutralEnd < length && types[neutralEnd] === 'N') {
            neutralEnd++;
        }

        const otherSide = neutralEnd < length ? (types[neutralEnd] === 'L' ? 'L' : 'R') : eos;
        const direction = before === otherSide ? before : embedding;
        for (let k = i; k < neutralEnd; k++) {
            types[k] = direction;
        }

        i = neutralEnd;
    }

    return types;
}

/**
 * @engineInternal
*/
// The left-to-right order of the units of a line, as indexes into the array of levels: from the right to the left
// for the units of odd levels (UAX #9, rule L2), the units of the highest level first, down to the lowest odd level
// the line has.
export function getVisualOrder (levels: number[]): number[] {
    const length = levels.length;
    const order = new Array<number>(length);
    let lowest = 255;
    let highest = 0;
    for (let i = 0; i < length; i++) {
        order[i] = i;
        if ((levels[i] & 1) === 1 && levels[i] < lowest) {
            lowest = levels[i];
        }

        if (levels[i] > highest) {
            highest = levels[i];
        }
    }

    for (let level = highest; level >= lowest; level--) {
        let start = 0;
        while (start < length) {
            if (levels[start] < level) {
                start++;
                continue;
            }

            let end = start;
            while (end < length && levels[end] >= level) {
                end++;
            }

            for (let a = start, b = end - 1; a < b; a++, b--) {
                const swapped = order[a];
                order[a] = order[b];
                order[b] = swapped;
            }

            start = end;
        }
    }

    return order;
}

/**
 * @engineInternal
*/
// The unit to draw in place of a unit of an odd level: the other half of a pair of brackets, or the unit itself
// when it has no mirrored form (UAX #9, rule L3).
export function getMirroredUnit (unit: string): string {
    if (unit.length === 0 || unit.length > 2) {
        return unit;
    }

    const codePoint = getCodePointAt(unit, 0);
    const mirrored = getMirroredCodePoint(codePoint);

    return mirrored === codePoint ? unit : String.fromCodePoint(mirrored);
}
