/*
 Copyright (c) 2013-2016 Chukong Technologies Inc.
 Copyright (c) 2017-2023 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import { CCObjectFlags, Vec2, Vec3 } from '../../../core';
import { Node } from '../../../scene-graph';
import type { RTLParagraphLabel } from '../../assembler/label/rtl/bitmap';
import { hit, Link } from '../../assembler/label/rtl/layout';
import { Label } from '../label';
import type { RichText } from '../rich-text';

const childName = 'RICHTEXT_RTL_CHILD';
const childFlags = CCObjectFlags.DontSave | CCObjectFlags.HideInHierarchy;

// instantiate() copies even DontSave children, but skips the runtime paragraph
// inputs. Discard only those copies before their first onEnable.
export function discardClonedLabels (parent: Node): void {
    for (const child of parent.children) {
        if (child.name !== childName || (child.hideFlags & childFlags) !== childFlags) continue;
        const label = child.getComponent(Label);
        if (label?.name === childName && !('_rtlFontColor' in label)) releaseRTLLabel(label);
    }
}

// Keep a whole paragraph on one quad. A shaped word can span multiple style
// runs, so the ordinary pool of independently painted labels cannot be used.
export function prepareRTLLabel (rich: RichText, label?: RTLParagraphLabel): RTLParagraphLabel {
    if (!label) {
        const node = new Node(childName);
        node.hideFlags |= childFlags;
        node.layer = rich.node.layer;
        node.parent = rich.node;
        label = node.addComponent(Label) as RTLParagraphLabel;
        label.name = childName;
    }
    label._rtlFontColor = rich.fontColor;
    label._rtlMaxWidth = rich.maxWidth;
    return label;
}

export function updateRTLLabel (rich: RichText, label: RTLParagraphLabel): void {
    const parent = rich.node._getUITransformComp()!;
    label.fontFamily = rich.fontFamily;
    label.fontSize = rich.fontSize;
    label.lineHeight = rich.lineHeight;
    label.horizontalAlign = rich.horizontalAlign;
    label.string = rich.string;
    const trans = label.node._getUITransformComp()!;
    trans.setAnchorPoint(parent.anchorPoint);
    label.rtl = true;
    const font = rich.useSystemFont ? null : rich.font;
    // Changing the font already forces an immediate assembler update.
    if (label.font !== font) label.font = font;
    else {
        label._markForUpdateRenderData();
        label.updateRenderData();
    }
    parent.setContentSize(trans.contentSize);
}

export function releaseRTLLabel (label: Label): void {
    label.node.active = false;
    label.node.destroy();
}

export function richLinkAt (label: RTLParagraphLabel, point: Vec2): Link | undefined {
    const bitmap = label._rtlBitmap;
    if (!bitmap || !label.string) return undefined;
    const tr = label.node._getUITransformComp()!;
    const local = tr.convertToNodeSpaceAR(new Vec3(point.x, point.y, 0));
    return hit(
        bitmap.layout,
        (local.x / tr.width + tr.anchorX) * (bitmap.layout.width + 2 * bitmap.horizontalInset) - bitmap.horizontalInset,
        tr.height * (1 - tr.anchorY) - local.y - bitmap.padding,
    );
}
