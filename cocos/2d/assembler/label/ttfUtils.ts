/*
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
import { USE_RTL_LABEL } from 'internal:constants';
import { CacheMode, Label } from '../../components';
import type { ISharedLabelData } from './font-utils';
import type { UITransform } from '../../framework/ui-transform';
import { dynamicAtlasManager } from '../../utils/dynamic-atlas/atlas-manager';
import { TextProcessing } from './text-processing';
import type { TextOutputLayoutData, TextOutputRenderData } from './text-output-data';
import type { TextStyle } from './text-style';
import type { TextLayout } from './text-layout';
import { view } from '../../../ui/view';
import { approx } from '../../../core';
import { CssFontFamily, getCanvasFontFamily } from '../../utils/font-family';

import { clearRTL, paintRTL } from './rtl/bitmap';

const Overflow = Label.Overflow;

export class TTFUtils {
    updateProcessingData (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        outputRenderData: TextOutputRenderData,
        comp: Label,
        trans: UITransform,
    ): void {
        // font info // both
        style.isSystemFontUsed = comp.useSystemFont;
        style.fontSize = comp.fontSize;

        // node info // both
        outputLayoutData.nodeContentSize.width = outputLayoutData.canvasSize.width = trans.width;
        outputLayoutData.nodeContentSize.height = outputLayoutData.canvasSize.height = trans.height;
        // layout info
        layout.lineHeight = comp.lineHeight; // both
        layout.overFlow = comp.overflow; // layout only // but change render
        if (comp.overflow === Overflow.NONE) {
            layout.wrapping = false;
        } else if (comp.overflow === Overflow.RESIZE_HEIGHT) {
            layout.wrapping = true;
        } else {
            layout.wrapping = comp.enableWrapText; // layout only // but change render
        }

        // effect info // both
        style.isBold = comp.isBold;
        style.isItalic = comp.isItalic;
        style.isUnderline = comp.isUnderline;
        style.underlineHeight = comp.underlineHeight;

        // outline// both
        const isOutlined = comp.enableOutline && comp.outlineWidth > 0;
        if (isOutlined) {
            style.isOutlined = true;
            style.outlineColor.set(comp.outlineColor);
            style.outlineWidth = comp.outlineWidth;
        } else {
            style.isOutlined = false;
        }

        // shadow// both
        const isShadow = comp.enableShadow && (comp.shadowBlur > 0 || !approx(comp.shadowOffset.x, 0) || !approx(comp.shadowOffset.y, 0));
        if (isShadow) {
            style.hasShadow = true;
            style.shadowColor.set(comp.shadowColor);
            style.shadowBlur = comp.shadowBlur;
            style.shadowOffsetX = comp.shadowOffset.x;
            style.shadowOffsetY = comp.shadowOffset.y;
        } else {
            style.hasShadow = false;
        }

        // render info
        style.color.set(comp.color);// may opacity bug // render Only
        outputRenderData.texture = comp.spriteFrame; // render Only
        outputRenderData.uiTransAnchorX = trans.anchorX; // render Only
        outputRenderData.uiTransAnchorY = trans.anchorY; // render Only

        layout.horizontalAlign = comp.horizontalAlign; // render Only
        layout.verticalAlign = comp.verticalAlign; // render Only
    }

    getAssemblerData (): ISharedLabelData {
        const sharedLabelData = Label._canvasPool.get();
        if (!USE_RTL_LABEL) sharedLabelData.canvas.width = sharedLabelData.canvas.height = 1;
        return sharedLabelData;
    }

    resetAssemblerData (assemblerData: ISharedLabelData): void {
        if (assemblerData) {
            Label._canvasPool.put(assemblerData);
        }
    }

    updateRenderData (comp: Label): void {
        const renderData = comp.renderData;
        if (!renderData) { return; }

        // Fixed bounds and font effects use the existing TTF metrics, fitting
        // and effect passes. Only unstyled, auto-height text needs the RTL layout.
        const rtl = USE_RTL_LABEL && renderData.vertDirty && comp.rtl;
        const autoHeight = rtl && (comp.overflow === Overflow.NONE || comp.overflow === Overflow.RESIZE_HEIGHT);
        if (rtl && (!comp.string || (autoHeight && !comp.isBold && !comp.isItalic
            && !comp.isUnderline && !comp.enableOutline && !comp.enableShadow))) {
            if (comp.string) paintRTL(comp, this._updateFontFamily(comp), view.getScaleX(), TextProcessing.instance);
            else clearRTL(comp, autoHeight);
            this.updateVertexData(comp);
            renderData.vertDirty = false;
            renderData.textureDirty = true;
        } else if (renderData.vertDirty) {
            const trans = comp.node._getUITransformComp()!;
            const processing = TextProcessing.instance;
            const style = comp.textStyle;
            const layout = comp.textLayout;
            const outputLayoutData = comp.textLayoutData;
            const outputRenderData = comp.textRenderData;
            if (USE_RTL_LABEL) {
                style.rtl = comp.rtl;
                if (style.rtl) {
                    comp.ttfSpriteFrame!._hasAtlasBorder = false;
                    comp.ttfSpriteFrame!.packable = true;
                }
            }
            style.fontScale = view.getScaleX();
            this.updateProcessingData(style, layout, outputLayoutData, outputRenderData, comp, trans);
            // use canvas in assemblerData // to do to optimize
            processing.setCanvasUsed(comp.assemblerData!.canvas, comp.assemblerData!.context);
            style.fontFamily = this._updateFontFamily(comp);
            if (comp.cacheMode === CacheMode.BITMAP) comp.detachTtfSpriteFrame();

            // TextProcessing
            processing.processingString(false, style, layout, outputLayoutData, comp.string);
            processing.generateRenderInfo(
                false,
                style,
                layout,
                outputLayoutData,
                outputRenderData,
                comp.string,
                this.generateVertexData,
            );

            comp.actualFontSize = style.actualFontSize;
            trans.setContentSize(outputLayoutData.nodeContentSize);

            const datalist = renderData.data;
            const vertexBuffer = outputRenderData.vertexBuffer;
            datalist[0] = vertexBuffer[0];
            datalist[1] = vertexBuffer[1];
            datalist[2] = vertexBuffer[2];
            datalist[3] = vertexBuffer[3];

            renderData.vertDirty = false;
            renderData.textureDirty = true;
            comp.contentWidth = outputLayoutData.nodeContentSize.width;
        }

        if (renderData.textureDirty) {
            // Size callbacks may reset the atlas. Pack only after layout has
            // settled, reusing the painted source for texture-only updates.
            this._calDynamicAtlas(comp, comp.textLayoutData);
            this.updateUVs(comp);
        }

        if (comp.spriteFrame) {
            const renderData = comp.renderData;
            renderData.updateRenderData(comp, comp.spriteFrame);
        }
    }

    // callBack function
    generateVertexData (style: TextStyle, outputLayoutData: TextOutputLayoutData, outputRenderData: TextOutputRenderData): void {
        const data = outputRenderData.vertexBuffer;
        const nodeContentSize = outputLayoutData.nodeContentSize;
        const width = nodeContentSize.width;
        const height = nodeContentSize.height;
        const appX = outputRenderData.uiTransAnchorX * width;
        const appY = outputRenderData.uiTransAnchorY * height;

        data[0].x = -appX; // l
        data[0].y = -appY; // b
        data[1].x = width - appX; // r
        data[1].y = -appY; // b
        data[2].x = -appX; // l
        data[2].y = height - appY; // t
        data[3].x = width - appX; // r
        data[3].y = height - appY; // t
    }

    updateVertexData (comp: Label): void {
        // no needs to update vertex data
    }

    updateUVs (comp: Label): void {
        // no needs to update uv data
    }

    _updateFontFamily (comp: Label): CssFontFamily {
        return getCanvasFontFamily(comp);
    }

    _calDynamicAtlas (comp: Label, outputLayoutData: TextOutputLayoutData): void {
        if (comp.cacheMode !== CacheMode.BITMAP || outputLayoutData.canvasSize.width <= 0 || outputLayoutData.canvasSize.height <= 0) return;
        const frame = comp.ttfSpriteFrame!;
        dynamicAtlasManager.packToDynamicAtlas(comp, frame);
        // TODO update material and uv
    }
}
