/*
 Copyright (c) 2023 Xiamen Yaji Software Co., Ltd.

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
import { ANDROID, JSB } from 'internal:constants';
import { Texture2D } from '../../../asset/assets';
import { WrapMode } from '../../../asset/assets/asset-enum';
import { cclegacy, Color, Rect, Vec2 } from '../../../core';
import { logID, warnID } from '../../../core/platform';
import { SpriteFrame } from '../../assets';
import { FontAtlas, FontLetterDefinition } from '../../assets/bitmap-font';
import { HorizontalTextAlignment, Overflow, VerticalTextAlignment } from '../../components/label';
import { CanvasPool, getLetterKey, ISharedLabelData, shareLabelInfo } from './font-utils';
import { TextOutputLayoutData, TextOutputRenderData } from './text-output-data';
import { TextStyle } from './text-style';
import { TextLayout } from './text-layout';
import { RTL_ENABLED } from '../../utils/text-direction';
import {
    isExplicitDirectionCode,
    analyzeLayoutText,
    adjustCutToken,
    createRtlLayoutState,
    endsPastLine,
    enterLine,
    getLineAlign,
    getPlatformText,
    getUnitTile,
    getUnitsDrawnFromEnd,
    ILineUnit,
    IRtlLayoutState,
    ITextUnits,
    orderLine,
    resolveParagraphDirection,
    setLineDirection,
    splitTextUnits,
} from './text-layout-rtl';
import {
    BASELINE_RATIO,
    fragmentText,
    getBaselineOffset,
    getSymbolCodeAt,
    getSymbolLength,
    isUnicodeCJK,
    isUnicodeSpace,
    safeMeasureText,
} from '../../utils/text-utils';
import type { Batcher2D } from '../../renderer/batcher-2d';
import { buildFontDesc, CssFontFamily } from '../../utils/font-family';

const Alignment = [
    'left', // macro.TextAlignment.LEFT
    'center', // macro.TextAlignment.CENTER
    'right', // macro.TextAlignment.RIGHT
];
const MAX_SIZE = 2048;
const _BASELINE_OFFSET = getBaselineOffset();
const _invisibleAlpha = (1 / 255).toFixed(3);
const MAX_CALCULATION_NUM = 3;

// LRM, RLM or ALM: a strong character that only gives the direction of a line, and takes no room.
function isStrongDirectionMark (codePoint: number): boolean {
    return codePoint === 0x200E || codePoint === 0x200F || codePoint === 0x061C;
}

export interface IRenderData {
    x: number;
    y: number;
    z: number;
    u: number;
    v: number;
    color: Color;
}

class LetterInfo {
    public char = '';
    public valid = true;
    public x = 0;
    public y = 0;
    public line = 0;
    public hash = '';
}

export class TextProcessing {
    // -------------------- Common Part --------------------------
    public static instance: TextProcessing;
    constructor () {
        const canvasData = this._canvasData = CanvasPool.getInstance().get();
        this._canvas = canvasData.canvas;
        this._context = canvasData.context;
    }

    public destroy (): void {
        CanvasPool.getInstance().put(this._canvasData!);
        this._canvasData = null;
        this._canvas = null;
        this._context = null;
        this._lettersInfo.length = 0;
    }

    public processingString (
        isBmFont: boolean,
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        out?: string[],
    ): void {
        if (!isBmFont) {
            let loopTime = 0;
            this._fontScale = this._getStyleFontScale(style.fontSize, style.fontScale);
            this._updatePaddingRect(style, outputLayoutData);
            this._calculateLabelFont(style, layout, outputLayoutData, inputString);
            // check & limit canvas size
            while ((outputLayoutData.canvasSize.width > MAX_SIZE || outputLayoutData.canvasSize.height > MAX_SIZE)
                && (loopTime <= MAX_CALCULATION_NUM)) {
                loopTime++;
                if (loopTime > MAX_CALCULATION_NUM) {
                    this._fontScale = 1;
                } else {
                    // Current Canvas Size max dimension
                    const maxValue = Math.max(outputLayoutData.canvasSize.width, outputLayoutData.canvasSize.height);
                    const canvasScaleToMaxSizeRatio = MAX_SIZE / maxValue;
                    this._fontScale *=  canvasScaleToMaxSizeRatio;
                    this._fontScale = Math.max(0.1, this._fontScale);
                }

                this._updatePaddingRect(style, outputLayoutData);
                this._calculateLabelFont(style, layout, outputLayoutData, inputString);
            }
        } else {
            if (!style.fntConfig) { // for char
                this._fontScale = this._getStyleFontScale(style.originFontSize, style.fontScale);
            } else {
                this._fontScale = 1;
            }
            shareLabelInfo.fontScale = this._fontScale;
            this._setupBMFontOverflowMetrics(layout, outputLayoutData);
            this._updateFontScale(style);
            this._alignText(style, layout, outputLayoutData, inputString);
        }
        if (out) {
            out = outputLayoutData.parsedString;
        }
    }

    public generateRenderInfo (
        isBmFont: boolean,
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        outputRenderData: TextOutputRenderData,
        inputString: string,
        callback: AnyFunction,
    ): void {
        if (!isBmFont) {
            this._updateLabelDimensions(style, layout, outputLayoutData);
            this._updateTexture(style, layout, outputLayoutData, outputRenderData);
            this.generateVertexData(isBmFont, style, layout, outputLayoutData, outputRenderData, inputString, callback);
        } else {
            this._computeAlignmentOffset(style, layout, outputLayoutData);
            this.generateVertexData(isBmFont, style, layout, outputLayoutData, outputRenderData, inputString, callback);
        }
    }

    public setCanvasUsed (canvas: HTMLCanvasElement, content: CanvasRenderingContext2D | null): void {
        this._canvas = canvas;
        this._context = content;
    }
    // -------------------- Common Part --------------------------

    // -------------------- Canvas Mode Part --------------------------

    // -------------------- String Processing Part --------------------------
    private _context: CanvasRenderingContext2D | null = null;
    private _canvas: HTMLCanvasElement | null = null;
    private _canvasData: ISharedLabelData | null = null;

    private _lettersInfo: LetterInfo[] = [];
    private _tmpRect = new Rect();
    // the state of the layout of the text that needs the right-to-left rules; a text that needs none of them, or
    // a build in which the feature is left out, leaves it inactive and allocates nothing for it
    private readonly _rtl: IRtlLayoutState | null = RTL_ENABLED ? createRtlLayoutState() : null;

    private _maxFontSize = 100;
    private _fontScale = 1;

    private _getStyleFontScale (fontSize: number, fontScale: number): number {
        let scale = fontScale;
        const maxFontSize = this._maxFontSize;
        if (scale * fontSize > maxFontSize && fontSize < maxFontSize) { // Font size limit
            scale = maxFontSize / fontSize;
        }
        if (scale < 1) { scale = 1; }
        return scale;
    }

    private _calculateLabelFont (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
    ): void {
        if (!this._context) {
            return;
        }

        style.actualFontSize = style.fontSize * this._fontScale;
        if (ANDROID) {
            // Android restriction only accepts integer font sizes
            style.actualFontSize = Math.floor(style.actualFontSize);
            this._fontScale = style.actualFontSize / style.fontSize;
        }
        const paragraphedStrings = inputString.split('\n');

        const _splitStrings = outputLayoutData.parsedString = paragraphedStrings;
        const _fontDesc = this._getFontDesc(style.actualFontSize, style.fontFamily, style.isBold, style.isItalic);
        this._context.font = style.fontDesc = _fontDesc;

        // Directions of the paragraphs; wrapping replaces them with one entry per wrapped line, each one keeping the
        // direction of its paragraph
        outputLayoutData.lineIsRtl = RTL_ENABLED
            ? paragraphedStrings.map((paragraph) => resolveParagraphDirection(this._context!, paragraph, layout.direction))
            : new Array<boolean>(paragraphedStrings.length).fill(false);

        const { canvasSize, nodeContentSize, canvasPadding, contentSizeExtend } = outputLayoutData;
        const fontScale = this._fontScale;

        switch (layout.overFlow) {
        case Overflow.NONE: {
            let canvasSizeX = 0;
            let canvasSizeY = 0;
            for (let i = 0; i < paragraphedStrings.length; ++i) {
                if (RTL_ENABLED) {
                    setLineDirection(this._context, outputLayoutData.lineIsRtl[i]);
                }
                const paraLength = safeMeasureText(this._context, paragraphedStrings[i], _fontDesc);
                canvasSizeX = canvasSizeX > paraLength ? canvasSizeX : paraLength;
            }
            canvasSizeY = (_splitStrings.length + BASELINE_RATIO) * this._getLineHeight(layout.lineHeight, style.actualFontSize, style.fontSize);
            const rawWidth = canvasSizeX;
            const rawHeight = canvasSizeY;

            canvasSize.width = rawWidth + canvasPadding.width * fontScale;
            canvasSize.height = rawHeight + canvasPadding.height * fontScale;
            nodeContentSize.width = (rawWidth + contentSizeExtend.width * fontScale) / fontScale;
            nodeContentSize.height = (rawHeight + contentSizeExtend.height * fontScale) / fontScale;
            break;
        }
        case Overflow.SHRINK: {
            this._calculateShrinkFont(paragraphedStrings, style, layout, outputLayoutData);
            this._calculateWrapText(paragraphedStrings, style, layout, outputLayoutData);
            canvasSize.width  = nodeContentSize.width * fontScale;
            canvasSize.height = nodeContentSize.height * fontScale;
            break;
        }
        case Overflow.CLAMP: {
            this._calculateWrapText(paragraphedStrings, style, layout, outputLayoutData);
            canvasSize.width  = nodeContentSize.width * fontScale;
            canvasSize.height = nodeContentSize.height * fontScale;
            break;
        }
        case Overflow.RESIZE_HEIGHT: {
            this._calculateWrapText(paragraphedStrings, style, layout, outputLayoutData);
            const rawHeight = (outputLayoutData.parsedString.length + BASELINE_RATIO)
            * this._getLineHeight(layout.lineHeight, style.actualFontSize, style.fontSize);

            canvasSize.width  = nodeContentSize.width * fontScale;
            canvasSize.height = (rawHeight + canvasPadding.height * fontScale);
            // set node height
            nodeContentSize.height = (rawHeight + contentSizeExtend.height * fontScale) / fontScale;
            break;
        }
        default: {
            // nop
        }
        }
    }

    // can cache
    private _getFontDesc (fontSize: number, fontFamily: CssFontFamily, isBold: boolean, isItalic: boolean): string {
        return buildFontDesc(fontSize, fontFamily, isBold, isItalic);
    }

    // can cache
    private _getLineHeight (lineHeight: number, fontSize: number, drawFontsize: number): number {
        let nodeSpacingY = lineHeight;
        if (nodeSpacingY === 0) {
            nodeSpacingY = fontSize;
        } else {
            nodeSpacingY = nodeSpacingY * fontSize / drawFontsize;
        }

        return nodeSpacingY;
    }

    private _calculateShrinkFont (paragraphedStrings: string[], style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        if (!this._context) return;
        let _fontDesc = this._getFontDesc(style.actualFontSize, style.fontFamily, style.isBold, style.isItalic);
        this._context.font = _fontDesc;
        const paragraphLength = paragraphedStrings.map((para, i) => {
            if (RTL_ENABLED) {
                setLineDirection(this._context!, outputLayoutData.lineIsRtl[i]);
            }
            return safeMeasureText(this._context!, para, _fontDesc);
        });

        let i = 0;
        let totalHeight = 0;
        let maxLength = 0;
        let _fontSize = style.actualFontSize;

        const { canvasSize, nodeContentSize, canvasPadding } = outputLayoutData;
        const fontScale = this._fontScale;

        if (layout.wrapping) {
            const canvasWidthNoMargin = nodeContentSize.width * fontScale;
            const canvasHeightNoMargin = nodeContentSize.height * fontScale;
            if (canvasWidthNoMargin < 0 || canvasHeightNoMargin < 0) {
                return;
            }
            totalHeight = canvasHeightNoMargin + 1;
            const actualFontSize = style.actualFontSize + 1;
            let textFragment: string[] = [];
            let left = 0;
            let right = actualFontSize | 0;
            let mid = 0;

            while (left < right) {
                mid = (left + right + 1) >> 1;

                if (mid <= 0) {
                    logID(4003);
                    break;
                }

                _fontSize = mid;
                _fontDesc = this._getFontDesc(_fontSize, style.fontFamily, style.isBold, style.isItalic);
                this._context.font = _fontDesc;
                const lineHeight = this._getLineHeight(layout.lineHeight, _fontSize, style.fontSize);

                totalHeight = 0;
                for (i = 0; i < paragraphedStrings.length; ++i) {
                    if (RTL_ENABLED) {
                        setLineDirection(this._context, outputLayoutData.lineIsRtl[i]);
                    }
                    const allWidth = safeMeasureText(this._context, paragraphedStrings[i], _fontDesc);
                    textFragment = fragmentText(
                        paragraphedStrings[i],
                        allWidth,
                        canvasWidthNoMargin,
                        this._measureText(this._context, _fontDesc),
                    );
                    totalHeight += textFragment.length * lineHeight;
                }

                if (totalHeight > canvasHeightNoMargin) {
                    right = mid - 1;
                } else {
                    left = mid;
                }
            }

            if (left === 0) {
                logID(4003);
            } else {
                _fontSize = left;
                _fontDesc = this._getFontDesc(_fontSize, style.fontFamily, style.isBold, style.isItalic);
                this._context.font = _fontDesc;
            }
        } else {
            totalHeight = paragraphedStrings.length * this._getLineHeight(layout.lineHeight, _fontSize, style.fontSize);

            for (i = 0; i < paragraphedStrings.length; ++i) {
                if (maxLength < paragraphLength[i]) {
                    maxLength = paragraphLength[i];
                }
            }
            const scaleX = (canvasSize.width - canvasPadding.width) * fontScale / maxLength;
            const scaleY = (canvasSize.height * fontScale) / totalHeight;

            _fontSize = (style.actualFontSize * Math.min(1, scaleX, scaleY)) | 0;
            _fontDesc = this._getFontDesc(_fontSize, style.fontFamily, style.isBold, style.isItalic);
            this._context.font = _fontDesc;
        }

        style.actualFontSize = _fontSize;
        style.fontDesc = _fontDesc;
    }

    private _calculateWrapText (paragraphedStrings: string[], style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        if (!layout.wrapping || !this._context) return;

        let _splitStrings: string[] = [];
        let _lineIsRtl: boolean[] = [];
        const canvasWidthNoMargin = outputLayoutData.nodeContentSize.width * this._fontScale;
        const _fontDesc = this._getFontDesc(style.actualFontSize, style.fontFamily, style.isBold, style.isItalic);
        this._context.font = _fontDesc;
        for (let i = 0; i < paragraphedStrings.length; ++i) {
            const isRtl = RTL_ENABLED && resolveParagraphDirection(this._context, paragraphedStrings[i], layout.direction);
            const allWidth = safeMeasureText(this._context, paragraphedStrings[i], _fontDesc);
            const textFragment = fragmentText(
                paragraphedStrings[i],
                allWidth,
                canvasWidthNoMargin,
                this._measureText(this._context, _fontDesc),
            );
            _splitStrings = _splitStrings.concat(textFragment);
            if (RTL_ENABLED) {
                _lineIsRtl = _lineIsRtl.concat(textFragment.map(() => isRtl));
            }
        }
        outputLayoutData.parsedString = _splitStrings;
        outputLayoutData.lineIsRtl = RTL_ENABLED ? _lineIsRtl : new Array<boolean>(_splitStrings.length).fill(false);
        style.fontDesc = _fontDesc;
    }

    private _measureText (ctx: CanvasRenderingContext2D, fontDesc: string): (str: string) => number {
        return (str: string): number => safeMeasureText(ctx, str, fontDesc);
    }

    private _updatePaddingRect (style: TextStyle, outputLayoutData: TextOutputLayoutData): void {
        let top = 0;
        let bottom = 0;
        let left = 0;
        let right = 0;
        let outlineWidth = 0;
        const { contentSizeExtend, canvasPadding } = outputLayoutData;
        contentSizeExtend.width = contentSizeExtend.height = 0;
        if (style.isOutlined) {
            outlineWidth = style.outlineWidth;
            top = bottom = left = right = outlineWidth;
            contentSizeExtend.width = contentSizeExtend.height = outlineWidth * 2;
        }
        if (style.hasShadow) {
            const shadowWidth = style.shadowBlur + outlineWidth;
            const offsetX = style.shadowOffsetX;
            const offsetY = style.shadowOffsetY;
            left = Math.max(left, -offsetX + shadowWidth);
            right = Math.max(right, offsetX + shadowWidth);
            top = Math.max(top, offsetY + shadowWidth);
            bottom = Math.max(bottom, -offsetY + shadowWidth);
        }
        if (style.isItalic) {
            // 0.0174532925 = 3.141592653 / 180
            const offset = style.fontSize * Math.tan(12 * 0.0174532925);
            right += offset;
            contentSizeExtend.width += offset;
        }
        canvasPadding.x = left;
        canvasPadding.y = top;
        canvasPadding.width = left + right;
        canvasPadding.height = top + bottom;
    }

    // -------------------- String Processing Part --------------------------

    // -------------------- Render Processing Part --------------------------

    private _updateLabelDimensions (style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        const { canvasSize } = outputLayoutData;
        canvasSize.width = Math.min(canvasSize.width, MAX_SIZE);
        canvasSize.height = Math.min(canvasSize.height, MAX_SIZE);

        const canvas = this._canvas!;
        const context = this._context!;

        canvas.width = canvasSize.width;
        canvas.height = canvasSize.height;

        context.font = style.fontDesc;
        // align
        context.textAlign = Alignment[layout.horizontalAlign] as CanvasTextAlign;
        context.textBaseline = 'alphabetic';
    }

    private _calculateFillTextStartPosition (style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        let labelX = 0;
        const { canvasSize, canvasPadding } = outputLayoutData;
        if (layout.horizontalAlign === HorizontalTextAlignment.RIGHT as number) {
            labelX = canvasSize.width - canvasPadding.width;
        } else if (layout.horizontalAlign === HorizontalTextAlignment.CENTER as number) {
            labelX = (canvasSize.width - canvasPadding.width) / 2;
        }

        const lineHeight = this._getLineHeight(layout.lineHeight, style.actualFontSize, style.fontSize);
        const drawStartY = lineHeight * (outputLayoutData.parsedString.length - 1);
        // TOP
        let firstLinelabelY = style.actualFontSize * (1 - BASELINE_RATIO / 2);
        if (layout.verticalAlign !== VerticalTextAlignment.TOP as number) {
            // free space in vertical direction
            let blank = drawStartY + canvasPadding.height + style.actualFontSize - canvasSize.height;
            if (layout.verticalAlign === VerticalTextAlignment.BOTTOM as number) {
                // Unlike BMFont, needs to reserve space below.
                blank += BASELINE_RATIO / 2 * style.actualFontSize;
                // BOTTOM
                firstLinelabelY -= blank;
            } else {
                // CENTER
                firstLinelabelY -= blank / 2;
            }
        }

        firstLinelabelY += _BASELINE_OFFSET * style.actualFontSize;

        outputLayoutData.startPosition.set(labelX + canvasPadding.x, firstLinelabelY + canvasPadding.y);
    }

    // The x position a line is anchored at.
    private _getLineAnchorX (align: number, outputLayoutData: TextOutputLayoutData): number {
        const { canvasSize, canvasPadding } = outputLayoutData;
        if (align === HorizontalTextAlignment.RIGHT as number) {
            return canvasSize.width - canvasPadding.width + canvasPadding.x;
        } else if (align === HorizontalTextAlignment.CENTER as number) {
            return (canvasSize.width - canvasPadding.width) / 2 + canvasPadding.x;
        }

        return canvasPadding.x;
    }

    private _updateTexture (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        outputRenderData: TextOutputRenderData,
    ): void {
        const context = this._context;
        const canvas = this._canvas;
        if (!context || !canvas) {
            return;
        }

        context.clearRect(0, 0, canvas.width, canvas.height);
        context.font = style.fontDesc;

        this._calculateFillTextStartPosition(style, layout, outputLayoutData);
        const lineHeight = this._getLineHeight(layout.lineHeight, style.actualFontSize, style.fontSize);
        // use round for line join to avoid sharp intersect point
        context.lineJoin = 'round';

        if (style.isOutlined) {
            context.fillStyle = `rgba(${style.outlineColor.r}, ${style.outlineColor.g}, ${style.outlineColor.b}, ${_invisibleAlpha})`;
            // Notice: fillRect twice will not effect
            context.fillRect(0, 0, canvas.width, canvas.height);
        } else {
            context.fillStyle = `rgba(${style.color.r}, ${style.color.g}, ${style.color.b}, ${_invisibleAlpha})`;
            context.fillRect(0, 0, canvas.width, canvas.height);
        }
        context.fillStyle = `rgb(${style.color.r}, ${style.color.g}, ${style.color.b})`;
        const { startPosition, parsedString, lineIsRtl } = outputLayoutData;
        // Use the value that has been amplified by fontScale
        const tempPos = new Vec2(startPosition.x, startPosition.y);
        let drawTextPosX = 0;
        let drawTextPosY = 0;
        // draw shadow and underline
        this._drawTextEffect(tempPos, lineHeight, style, layout, outputLayoutData);
        // draw text and outline
        for (let i = 0; i < parsedString.length; ++i) {
            drawTextPosY = tempPos.y + i * lineHeight;
            if (RTL_ENABLED) {
                setLineDirection(context, lineIsRtl[i]);
            }
            const lineAlign = RTL_ENABLED ? getLineAlign(context, i, style, layout, outputLayoutData) : layout.horizontalAlign;
            // The alignment has to follow the anchor, as a right-to-left line may be anchored at the right edge
            context.textAlign = Alignment[lineAlign] as CanvasTextAlign;
            drawTextPosX = this._getLineAnchorX(lineAlign, outputLayoutData);
            const text = RTL_ENABLED ? getPlatformText(context, parsedString[i], lineIsRtl[i]) : parsedString[i];
            //draw shadow
            if (style.hasShadow) {
                this._setupShadow(style);
                context.fillText(text, drawTextPosX, drawTextPosY);
            }
            //draw outline
            if (style.isOutlined) {
                this._setupOutline(style);
                context.strokeText(text, drawTextPosX, drawTextPosY);
            }
            //draw text
            if (!style.hasShadow || style.isOutlined) {
                context.fillText(text, drawTextPosX, drawTextPosY);
            }
        }

        if (style.hasShadow) {
            context.shadowColor = 'transparent';
        }

        this._uploadTexture(outputRenderData);
    }

    private _uploadTexture (outputRenderData: TextOutputRenderData): void {
        const canvas = this._canvas;
        if (outputRenderData.texture && canvas) {
            let tex: Texture2D;
            if (outputRenderData.texture instanceof SpriteFrame) {
                tex = (outputRenderData.texture.texture as Texture2D);
            } else {
                tex = outputRenderData.texture;
            }

            const uploadAgain = canvas.width !== 0 && canvas.height !== 0;

            if (uploadAgain) {
                const oldGfxTexture = tex.getGFXTexture();
                const oldGfxSampler = tex.getGFXSampler();

                tex.reset({
                    width: canvas.width,
                    height: canvas.height,
                    mipmapLevel: 1,
                });
                tex.uploadData(canvas);
                tex.setWrapMode(WrapMode.CLAMP_TO_EDGE, WrapMode.CLAMP_TO_EDGE);
                if (outputRenderData.texture instanceof SpriteFrame) {
                    outputRenderData.texture.rect = new Rect(0, 0, canvas.width, canvas.height);
                    outputRenderData.texture._calculateUV();
                }
                if (cclegacy.director.root && cclegacy.director.root.batcher2D) {
                    if (JSB) {
                        // NOTE: Release the old descriptor set cache referenced by old gfx texture and sampler.
                        // We should not release the new generated `tex.getGFXTexture()` and `tex.getGFXSampler()`
                        // since `tex.reset(...)` will reset `gfxTexture` and `gfxSampler`.
                        // The other non-JSB branch uses `tex.getHash()` which returns the hash value that will not be
                        // changed after `tex.reset(...)`, so there will be no problems for non-JSB branch.
                        (cclegacy.director.root.batcher2D as Batcher2D)._releaseDescriptorSetCache(oldGfxTexture, oldGfxSampler);
                    } else {
                        (cclegacy.director.root.batcher2D as Batcher2D)._releaseDescriptorSetCache(tex.getHash());
                    }
                }
            }
        }
    }

    private _drawTextEffect (
        startPosition: Vec2,
        lineHeight: number,
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
    ): void {
        if (!style.hasShadow && !style.isOutlined && !style.isUnderline) return;
        const context = this._context!;
        const { parsedString } = outputLayoutData;

        const isMultiple = parsedString.length > 1 && style.hasShadow;
        const measureText = this._measureText(this._context!, style.fontDesc);
        let drawTextPosX = 0;
        let drawTextPosY = 0;

        // draw shadow and (outline or text)
        for (let i = 0; i < parsedString.length; ++i) {
            // The direction decides the order of the runs of the line, for example of a trailing '!'
            if (RTL_ENABLED) {
                setLineDirection(context, outputLayoutData.lineIsRtl[i]);
            }
            const lineAlign = RTL_ENABLED ? getLineAlign(context, i, style, layout, outputLayoutData) : layout.horizontalAlign;
            drawTextPosX = this._getLineAnchorX(lineAlign, outputLayoutData);
            drawTextPosY = startPosition.y + i * lineHeight;
            const text = RTL_ENABLED ? getPlatformText(context, parsedString[i], outputLayoutData.lineIsRtl[i]) : parsedString[i];
            // multiple lines need to be drawn outline and fill text
            if (isMultiple) {
                context.textAlign = Alignment[lineAlign] as CanvasTextAlign;
                //draw shadow
                if (style.hasShadow) {
                    this._setupShadow(style);
                    context.fillText(text, drawTextPosX, drawTextPosY);
                }
                // draw outline
                if (style.isOutlined) {
                    this._setupOutline(style);
                    context.strokeText(text, drawTextPosX, drawTextPosY);
                }

                //draw text
                if (!style.hasShadow || style.isOutlined) {
                    context.fillText(text, drawTextPosX, drawTextPosY);
                }
            }

            // draw underline
            if (style.isUnderline) {
                const _drawUnderlineWidth = measureText(text);
                const _drawUnderlinePos = new Vec2();
                if (lineAlign === HorizontalTextAlignment.RIGHT as number) {
                    _drawUnderlinePos.x = drawTextPosX - _drawUnderlineWidth;
                } else if (lineAlign === HorizontalTextAlignment.CENTER as number) {
                    _drawUnderlinePos.x = drawTextPosX - (_drawUnderlineWidth / 2);
                } else {
                    _drawUnderlinePos.x = drawTextPosX;
                }
                _drawUnderlinePos.y = drawTextPosY + style.actualFontSize / 8;
                context.fillRect(_drawUnderlinePos.x, _drawUnderlinePos.y, _drawUnderlineWidth, style.underlineHeight * this._fontScale);
            }
        }

        if (isMultiple) {
            context.shadowColor = 'transparent';
        }
    }

    private _setupOutline (style: TextStyle): void {
        const context = this._context!;
        // draw outline need clear shadow
        context.shadowBlur = 0;
        context.shadowOffsetX = 0;
        context.shadowOffsetY = 0;
        context.strokeStyle = `rgba(${style.outlineColor.r}, ${style.outlineColor.g}, ${style.outlineColor.b}, ${style.outlineColor.a / 255})`;
        context.lineWidth = style.outlineWidth * 2 * this._fontScale;
    }

    private _setupShadow (style: TextStyle): void {
        const context = this._context!;
        const fontScale = this._fontScale;
        context.shadowColor = `rgba(${style.shadowColor.r}, ${style.shadowColor.g}, ${style.shadowColor.b}, ${style.shadowColor.a / 255})`;
        context.shadowBlur = style.shadowBlur * fontScale;
        context.shadowOffsetX = style.shadowOffsetX * fontScale;
        context.shadowOffsetY = -style.shadowOffsetY * fontScale;
    }

    // -------------------- Render Processing Part --------------------------

    private generateVertexData (
        isBmFont: boolean,
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        outputRenderData: TextOutputRenderData,
        inputString: string,
        callback: AnyFunction,
    ): void {
        if (!isBmFont) {
            this.updateQuatCount(outputRenderData); // update vbBuffer count
            callback(style, outputLayoutData, outputRenderData);
        } else {
            this._updateQuads(style, layout, outputLayoutData, outputRenderData, inputString, callback);
        }
    }

    private updateQuatCount (outputRenderData: TextOutputRenderData): void {
        const data: IRenderData[] = outputRenderData.vertexBuffer;
        const count = outputRenderData.quadCount;
        if (data.length !== count) {
            for (let i = data.length; i < count; i++) {
                data.push({
                    x: 0,
                    y: 0,
                    z: 0,
                    u: 0,
                    v: 0,
                    color: Color.WHITE.clone(),
                });
            }

            data.length = count;
        }
    }

    // -------------------- Canvas Mode Part ---------------------------
    // -------------------- Multiple Quad Mode Part --------------------

    private _setupBMFontOverflowMetrics (layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        const { nodeContentSize } = outputLayoutData;
        let newWidth = nodeContentSize.width;
        let newHeight = nodeContentSize.height;

        if (layout.overFlow === Overflow.RESIZE_HEIGHT as number) {
            newHeight = 0;
        }

        if (layout.overFlow === Overflow.NONE as number) {
            newWidth = 0;
            newHeight = 0;
        }

        layout.textWidthTemp = newWidth;
        layout.textHeightTemp = newHeight;
        layout.textDimensions.width = newWidth;
        layout.textDimensions.height = newHeight;
        layout.maxLineWidth = newWidth;
    }

    private _updateFontScale (style: TextStyle): void {
        style.bmfontScale = style.actualFontSize / (style.originFontSize * this._fontScale);
    }

    private _alignText (style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData, inputString: string): void {
        this._multilineTextWrap(style, layout, outputLayoutData, inputString, this._getFirstWordLen);

        // shrink
        if (layout.overFlow === Overflow.SHRINK as number) {
            if (style.fontSize > 0 && this._isVerticalClamp(style, layout, outputLayoutData, inputString, this)) {
                this._shrinkLabelToContentSize(style, layout, outputLayoutData, inputString, this._isVerticalClamp);
            }
            if (style.fontSize > 0 && this._isHorizontalNeedShrink(layout, outputLayoutData)) {
                this._shrinkLabelToContentSize(style, layout, outputLayoutData, inputString, this._isHorizontalClamp);
            }
        }
        this._parsedString(outputLayoutData, inputString, layout.numberOfLines);
    }

    // The text of every line, the letters of the line in the order they are read in. A line that holds no letter
    // is kept as an empty line, as the canvas mode keeps it.
    private _parsedString (outputLayoutData: TextOutputLayoutData, inputString: string, numberOfLines: number): void {
        const lines: string[] = [];
        let textFragment = '';
        let line = 0;
        const length = getSymbolLength(inputString);
        for (let i = 0; i < length; ++i) {
            const letterInfo = this._lettersInfo[i];
            if (!letterInfo.valid) { continue; }
            while (line < letterInfo.line) {
                lines.push(textFragment);
                textFragment = '';
                line++;
            }
            textFragment += letterInfo.char;
        }
        // the lines after the last letter hold no letter
        while (lines.length < numberOfLines) {
            lines.push(textFragment);
            textFragment = '';
        }
        outputLayoutData.parsedString = lines;
    }

    private _multilineTextWrap (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        nextTokenFunc: (arg0: TextStyle, arg1: TextLayout, arg2: ITextUnits, arg3: number, previousTile: number) => number,
    ): boolean {
        layout.linesWidth.length = 0;

        const _string = inputString;
        const state = RTL_ENABLED ? this._rtl : null;
        const units = splitTextUnits(_string, style, layout);
        const isCharMode = style.fntConfig == null;
        const fontAtlas = shareLabelInfo.fontAtlas!;
        // The kerning of a bitmap font is given for the tiles that are drawn, so it is looked up as the units are
        // placed: the one before on the line and the one being placed.
        const kerningDict = isCharMode ? null : style.fntConfig!.kerningDict;
        // the character of the tile of the last unit placed on the line being laid out
        let previousTile = -1;
        const lineIsRtl = outputLayoutData.lineIsRtl;
        lineIsRtl.length = 0;
        let paragraphsDirection: boolean[] = [];
        if (state) {
            const analysis = analyzeLayoutText(_string, style, layout);
            paragraphsDirection = analysis.paragraphsDirection;
            state.needsBidi = analysis.needsBidi;
            state.needsShaping = analysis.needsShaping;
            state.active = analysis.needsBidi || analysis.needsShaping;
            state.runFirst = -1;
            state.tokenEndsLine = false;
            state.lineStart = 0;
            state.drawnFromEnd = (isCharMode || !analysis.needsBidi)
                ? [] : getUnitsDrawnFromEnd(units, paragraphsDirection);
            state.lineRtl = paragraphsDirection[0] === true;
        }
        const needsRtlLayout = state !== null && state.active;
        // A line of a bitmap font that needs neither the bidi rules nor the shaping keeps the width it had before
        // the rtl-text work when it ends with a space: the pen before the space, not the ink of the letter before it.
        const keepsLegacyLineWidth = style.fntConfig != null && !needsRtlLayout;
        let paragraphIndex = 0;

        let lineIndex = 0;
        let nextTokenX = 0;
        let nextTokenY = 0;
        let longestLine = 0;
        let letterRight = 0;
        // the right edge of the last letter of the line that is not a space
        let inkRight = 0;

        let highestY = 0;
        let lowestY = 0;
        let letterDef: FontLetterDefinition | null = null;

        const _lineSpacing = 0; // use less?

        // the units of the line being laid out, in logical order, until the line is complete
        const lineUnits: ILineUnit[] = [];

        // Ends the line being laid out: a line that reads right to left, or holds a run that does, gets its units
        // in reading order from the right. `hangingEnd` for a line that wrapping made: the spaces at its end take
        // no room, as the canvas mode leaves them out. The ones before a line break of the text, or at the end of
        // the text, are kept.
        const closeLine = (hangingEnd: boolean): number => {
            const isRtl = RTL_ENABLED && paragraphsDirection[paragraphIndex] === true;
            lineIsRtl[lineIndex] = isRtl;
            if (state && state.needsBidi) {
                letterRight = orderLine(lineUnits, isRtl, letterRight, style, layout, hangingEnd, this._lettersInfo);
                lineUnits.length = 0;
            }
            if (longestLine < letterRight) {
                longestLine = letterRight;
            }

            return letterRight;
        };

        const starts = RTL_ENABLED ? units.starts : null;
        const lengths = RTL_ENABLED ? units.lengths : null;
        const glyphs = RTL_ENABLED ? units.glyphs : null;
        for (let unitIndex = 0; unitIndex < units.texts.length;) {
            const unitText = units.texts[unitIndex];
            const index = starts ? starts[unitIndex] : unitIndex;
            if (unitText === '\n') {
                layout.linesWidth.push(closeLine(false));
                letterRight = 0;
                inkRight = 0;
                lineIndex++;
                paragraphIndex++;
                nextTokenX = 0;
                previousTile = -1;
                if (state) {
                    state.runFirst = -1;
                    state.lineStart = unitIndex + 1;
                    state.lineRtl = paragraphsDirection[paragraphIndex] === true;
                }
                nextTokenY -= layout.lineHeight * this._getFontScale(style, layout) + _lineSpacing;
                this._recordPlaceholderInfo(index, unitText);
                unitIndex++;
                continue;
            }

            const tokenLen = nextTokenFunc.call(this, style, layout, units, unitIndex, previousTile);
            // A word cut short ends the line: the letter after the cut does not fit as the last one of the line, in
            // the form that makes it. The letters after the cut would fit on the line in the forms they take inside
            // a word, which would leave the line ending in a letter in its final form with a letter after it.
            const endsLine = state && state.tokenEndsLine;
            if (state) {
                state.tokenEndsLine = false;
            }
            let tokenHighestY = highestY;
            let tokenLowestY = lowestY;
            let tokenRight = letterRight;
            let nextLetterX = nextTokenX;
            const tokenInkRight = inkRight;
            let newLine = false;
            const letterPosition = new Vec2();
            const lineUnitCount = lineUnits.length;

            for (let tmp = 0; tmp < tokenLen; ++tmp) {
                const letterIndex = starts ? starts[unitIndex + tmp] : unitIndex + tmp;
                const character = units.texts[unitIndex + tmp];
                const letterLength = lengths ? lengths[unitIndex + tmp] : 1;
                if (state && state.active) {
                    enterLine(state, unitIndex + tmp);
                }
                if (RTL_ENABLED && letterLength > 1) {
                    // the unit stands for these symbols as well
                    for (let i = 1; i < letterLength; i++) {
                        this._recordPlaceholderInfo(letterIndex + i, '');
                    }
                }

                if (state && state.needsBidi && isExplicitDirectionCode(character.charCodeAt(0))) {
                    this._recordPlaceholderInfo(letterIndex, character);
                    lineUnits.push({ letterIndex: -1, text: character, shift: 0, advance: 0, width: 0, kerning: 0 });
                    continue;
                }
                if (isStrongDirectionMark(character.charCodeAt(0))) {
                    this._recordPlaceholderInfo(letterIndex, character);
                    if (state && state.needsBidi) {
                        lineUnits.push({ letterIndex: -1, text: character, shift: 0, advance: 0, width: 0, kerning: 0 });
                    }
                    continue;
                }
                if (character === '\r') {
                    this._recordPlaceholderInfo(letterIndex, character);
                    continue;
                }

                // In a bitmap font a letter is drawn with the tile of its form, which the token was measured with
                const glyph = (glyphs ? glyphs[unitIndex + tmp] : undefined) ?? character;
                if (RTL_ENABLED && glyph === '') {
                    // a letter of a ligature: it is drawn by the tile of the letter that starts it
                    this._recordPlaceholderInfo(letterIndex, character);
                    continue;
                }

                letterDef = fontAtlas.getLetterDefinitionForChar(glyph, shareLabelInfo);
                if (!letterDef) {
                    this._recordPlaceholderInfo(letterIndex, character);
                    if (style.fntConfig != null) {
                        logID(16354, style.fntConfig.atlasName as string, character);
                    } else {
                        logID(16355, style.fontFamily, character);
                    }
                    continue;
                }

                // the kerning of a bitmap font is given for the characters of its tiles
                const tile = glyph.codePointAt(0)!;
                let kerning = 0;
                if (kerningDict && previousTile >= 0) {
                    kerning = (kerningDict[((previousTile & 0xffff) << 16) | (tile & 0xffff)] || 0) * style.bmfontScale;
                    nextLetterX += kerning;
                }

                const letterX = nextLetterX + letterDef.offsetX * style.bmfontScale - shareLabelInfo.margin;

                if (layout.wrapping
                    && nextTokenX > 0
                    && endsPastLine(state, units, unitIndex + tmp, nextLetterX, letterDef, style, layout)) {
                    // the unit does not fit: the token starts the next line. The letters of the token that were
                    // laid on this line are not part of it, so the line ends where it did before the token
                    if (state) {
                        lineUnits.length = lineUnitCount;
                    }
                    if (!keepsLegacyLineWidth) {
                        letterRight = tokenInkRight;
                    }
                    layout.linesWidth.push(closeLine(true));
                    letterRight = 0;
                    inkRight = 0;
                    lineIndex++;
                    nextTokenX = 0;
                    previousTile = -1;
                    if (state) {
                        state.runFirst = -1;
                        state.lineStart = unitIndex;
                        state.lineRtl = paragraphsDirection[paragraphIndex] === true;
                    }
                    // the token is laid out again from its first letter, which takes its form from the line start
                    nextTokenY -= (layout.lineHeight * this._getFontScale(style, layout) + _lineSpacing);
                    newLine = true;
                    break;
                }

                letterPosition.x = letterX;
                letterPosition.y = nextTokenY - letterDef.offsetY * style.bmfontScale;
                // the text the unit stands for, in the order it is read in: with the letters right after it that
                // are drawn by the tile of a ligature, so that the text of the line stays as it was written
                let text = character;
                for (let next = unitIndex + tmp + 1;
                    RTL_ENABLED && next < unitIndex + tokenLen && glyphs !== null && glyphs[next] === '';
                    next++) {
                    text += units.texts[next];
                }
                this._recordLetterInfo(letterPosition, text, glyph, letterIndex, lineIndex);

                if (state && state.needsBidi) {
                    lineUnits.push({
                        letterIndex,
                        text: character,
                        shift: letterDef.offsetX * style.bmfontScale - shareLabelInfo.margin,
                        advance: letterDef.xAdvance * style.bmfontScale + layout.spacingX,
                        width: letterDef.w * style.bmfontScale,
                        kerning,
                    });
                }

                nextLetterX += letterDef.xAdvance * style.bmfontScale + layout.spacingX;
                previousTile = tile;

                tokenRight = letterPosition.x + letterDef.w * style.bmfontScale;
                if (!isUnicodeSpace(character)) {
                    inkRight = tokenRight;
                }

                if (tokenHighestY < letterPosition.y) {
                    tokenHighestY = letterPosition.y;
                }

                if (tokenLowestY > letterPosition.y - letterDef.h * style.bmfontScale) {
                    tokenLowestY = letterPosition.y - letterDef.h * style.bmfontScale;
                }
            } // end of for loop

            if (newLine) { continue; }

            nextTokenX = nextLetterX;
            letterRight = tokenRight;

            if (highestY < tokenHighestY) {
                highestY = tokenHighestY;
            }
            if (lowestY > tokenLowestY) {
                lowestY = tokenLowestY;
            }
            if (longestLine < letterRight) {
                longestLine = letterRight;
            }

            unitIndex += tokenLen;

            if (state && endsLine) {
                layout.linesWidth.push(closeLine(true));
                letterRight = 0;
                inkRight = 0;
                lineIndex++;
                nextTokenX = 0;
                previousTile = -1;
                state.runFirst = -1;
                state.lineStart = unitIndex;
                state.lineRtl = paragraphsDirection[paragraphIndex] === true;
                nextTokenY -= (layout.lineHeight * this._getFontScale(style, layout) + _lineSpacing);
            }
        } // end of for loop

        layout.linesWidth.push(closeLine(false));

        // A line that is reordered is measured by the glyphs where they are drawn, not by the positions they were
        // given before they were reordered.
        if (state && state.needsBidi) {
            longestLine = 0;
            for (const width of layout.linesWidth) {
                if (longestLine < width) {
                    longestLine = width;
                }
            }
        }

        layout.numberOfLines = lineIndex + 1;
        layout.textDesiredHeight = layout.numberOfLines * layout.lineHeight * this._getFontScale(style, layout);
        if (layout.numberOfLines > 1) {
            layout.textDesiredHeight += (layout.numberOfLines - 1) * _lineSpacing;
        }

        const { nodeContentSize } = outputLayoutData;

        nodeContentSize.width = layout.textWidthTemp;
        nodeContentSize.height = layout.textHeightTemp;
        if (layout.textWidthTemp <= 0) {
            nodeContentSize.width = parseFloat(longestLine.toFixed(2)) + shareLabelInfo.margin * 2;
        }
        if (layout.textHeightTemp <= 0) {
            nodeContentSize.height = parseFloat(layout.textDesiredHeight.toFixed(2)) + shareLabelInfo.margin * 2;
        }

        layout.tailoredTopY = nodeContentSize.height;
        layout.tailoredBottomY = 0;
        if (highestY > 0) {
            layout.tailoredTopY = nodeContentSize.height + highestY;
        }
        if (lowestY < -layout.textDesiredHeight) {
            layout.tailoredBottomY = layout.textDesiredHeight + lowestY;
        }

        return true;
    }

    private _recordPlaceholderInfo (letterIndex: number, char: string): void {
        const lettersInfo = this._lettersInfo;
        // the letters before this one may not have been laid out yet: a word is one letter for several symbols
        while (lettersInfo.length <= letterIndex) {
            lettersInfo.push(new LetterInfo());
        }

        lettersInfo[letterIndex].char = char;
        lettersInfo[letterIndex].hash = `${getSymbolCodeAt(char, 0)}${shareLabelInfo.hash}`;
        lettersInfo[letterIndex].valid = false;
    }

    // `text` is what the letter stands for, in the order it is read in, and `glyph` the character of the tile it
    // is drawn with
    private _recordLetterInfo (letterPosition: Vec2, text: string, glyph: string, letterIndex: number, lineIndex: number): void {
        const lettersInfo = this._lettersInfo;
        // the letters before this one may not have been laid out yet: a word is one letter for several symbols
        while (lettersInfo.length <= letterIndex) {
            lettersInfo.push(new LetterInfo());
        }

        const key = getLetterKey(glyph, shareLabelInfo);

        lettersInfo[letterIndex].line = lineIndex;
        lettersInfo[letterIndex].char = text;
        lettersInfo[letterIndex].hash = key;
        lettersInfo[letterIndex].valid = shareLabelInfo.fontAtlas!.getLetter(key).valid;
        lettersInfo[letterIndex].x = letterPosition.x;
        lettersInfo[letterIndex].y = letterPosition.y;
    }

    // The units of the token that starts at `unitIndex`: a character that is laid out on its own, or the letters
    // up to the next one of them. A word that is wider than the line is cut where the next letter no longer fits.
    // For a bitmap font the tile each letter of the token is drawn with is chosen on the way: a letter of the
    // Arabic block takes its form from the letters next to it on the line, and a letter that ends a line made
    // by wrapping, where a word is cut, its final form.
    private _getFirstWordLen (style: TextStyle, layout: TextLayout, units: ITextUnits, unitIndex: number, priorTile: number): number {
        const state = RTL_ENABLED ? this._rtl : null;
        let character = units.texts[unitIndex];
        if (isUnicodeCJK(character)
            || character === '\n'
            || isUnicodeSpace(character)
            || isStrongDirectionMark(character.charCodeAt(0))) {
            return 1;
        }

        const fontAtlas = shareLabelInfo.fontAtlas as FontAtlas;
        const isBitmapFont = style.fntConfig != null;
        const kerningDict = isBitmapFont ? style.fntConfig!.kerningDict : null;
        const kerningBefore = (previousTile: number, glyph: string): number => {
            if (!kerningDict || previousTile < 0 || glyph === '') {
                return 0;
            }

            const tile = glyph.codePointAt(0)!;
            return (kerningDict[((previousTile & 0xffff) << 16) | (tile & 0xffff)] || 0) * style.bmfontScale;
        };
        const tileOf = (index: number, isLast: boolean): FontLetterDefinition | null => (state && isBitmapFont
            ? getUnitTile(state, units, index, state.lineStart, isLast, fontAtlas)
            : fontAtlas.getLetterDefinitionForChar(units.texts[index], shareLabelInfo));
        const tooWide = (index: number, pen: number, letterDef: FontLetterDefinition): boolean => endsPastLine(state, units, index, pen, letterDef, style, layout);

        let len = 1;
        let letterDef = tileOf(unitIndex, false);
        if (!letterDef) {
            return len;
        }
        // the kerning of a bitmap font is given between the tiles next to each other on the line, the one before
        // the token among them, and is included in the pen the letters are measured at
        let previousTile = isBitmapFont ? priorTile : -1;
        const glyphs = RTL_ENABLED ? units.glyphs : null;
        let glyph = (glyphs ? glyphs[unitIndex] : undefined) ?? character;
        let nextLetterX = kerningBefore(previousTile, glyph)
            + letterDef.xAdvance * style.bmfontScale + layout.spacingX;
        if (isBitmapFont && glyph !== '') {
            previousTile = glyph.codePointAt(0)!;
        }
        // the first unit of the run of units drawn from the end each letter of the token is in
        if (state && state.active) {
            state.tokenPens.length = 0;
            state.tokenRuns.length = 0;
        }
        // The letters are measured as they are placed: a letter of a run that is drawn from the end is in the run
        // the letters placed before the token on the line end with. The state of the line is left as the
        // placement of the letters keeps it.
        if (state) {
            state.tokenEndsLine = false;
        }
        const runPlaced = state ? state.runFirst : -1;
        if (state && state.active) {
            enterLine(state, unitIndex);
        }
        // whether the token ends where a letter no longer fits in the line
        let cut = false;
        for (let index = unitIndex + 1; index < units.texts.length; ++index) {
            character = units.texts[index];
            if (isStrongDirectionMark(character.charCodeAt(0))) {
                // A direction mark is invisible and takes no room, but it does not end the word around it.
                if (state && state.active) {
                    enterLine(state, index);
                }
                len++;
                if (state && state.active) {
                    state.tokenPens.push(nextLetterX);
                    state.tokenRuns.push(state.runFirst);
                }
                continue;
            }

            letterDef = tileOf(index, false);
            if (state && state.active) {
                enterLine(state, index);
            }
            if (!letterDef) {
                if (RTL_ENABLED && isBitmapFont && glyphs !== null && glyphs[index] === '') {
                    // a letter of a ligature: it is drawn by the tile that was measured with the letter before it,
                    // at the place of that letter
                    len++;
                    if (state && state.active) {
                        state.tokenPens.push(nextLetterX);
                        state.tokenRuns.push(state.runFirst);
                    }
                    continue;
                }

                break;
            }

            glyph = (glyphs ? glyphs[index] : undefined) ?? character;
            // where the pen is when the letter is drawn, and the run it is in, for the form it takes where it ends
            // the line
            const pen = nextLetterX + kerningBefore(previousTile, glyph);
            if (state && state.active) {
                state.tokenPens.push(pen);
                state.tokenRuns.push(state.runFirst);
            }

            if (tooWide(index, pen, letterDef)) {
                cut = true;
                break;
            }

            nextLetterX = pen + letterDef.xAdvance * style.bmfontScale + layout.spacingX;
            if (isBitmapFont && glyph !== '') {
                previousTile = glyph.codePointAt(0)!;
            }
            if (character === '\n'
                || isUnicodeSpace(character)
                || isUnicodeCJK(character)) {
                break;
            }
            len++;
        }

        // Where a word is cut and the text wraps, the line ends with the last letter that fits as the last one of
        // the line, in the form that makes it: the letter that did not fit inside the word may fit there, as its
        // form may be narrower, and a letter that fitted inside the word may not, as its form may be wider. The
        // letters after it start the next line with the marks on them, where they take their forms inside a word.
        // A text that does not wrap is cut where the line ends all the same, but the letters after the cut go on
        // on the same line: the cut is no line end.
        if (state && isBitmapFont && cut && layout.wrapping) {
            state.runFirst = runPlaced;
            len = adjustCutToken(state, units, unitIndex, len, style, layout, fontAtlas);
        }
        if (state) {
            state.runFirst = runPlaced;
        }

        return len;
    }

    private _computeAlignmentOffset (style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData): void {
        const { nodeContentSize } = outputLayoutData;
        layout.linesOffsetX.length = 0;
        layout.letterOffsetY = 0;

        switch (layout.horizontalAlign) {
        case HorizontalTextAlignment.LEFT:
            for (let i = 0; i < layout.numberOfLines; ++i) {
                // a right-to-left line that is wider than the node keeps its beginning, as it is read from the right
                const isTooWide = RTL_ENABLED && outputLayoutData.lineIsRtl[i] && layout.linesWidth[i] > nodeContentSize.width;
                layout.linesOffsetX.push(isTooWide ? nodeContentSize.width - layout.linesWidth[i] : 0);
            }
            break;
        case HorizontalTextAlignment.CENTER:
            for (let i = 0, l = layout.linesWidth.length; i < l; i++) {
                layout.linesOffsetX.push((nodeContentSize.width - layout.linesWidth[i]) / 2);
            }
            break;
        case HorizontalTextAlignment.RIGHT:
            for (let i = 0, l = layout.linesWidth.length; i < l; i++) {
                layout.linesOffsetX.push(nodeContentSize.width - layout.linesWidth[i]);
            }
            break;
        default:
            break;
        }

        // TOP
        layout.letterOffsetY = nodeContentSize.height;
        if (layout.verticalAlign !== VerticalTextAlignment.TOP as number) {
            const blank = nodeContentSize.height - layout.textDesiredHeight
            + layout.lineHeight * this._getFontScale(style, layout) - style.originFontSize * this._fontScale * style.bmfontScale;
            if (layout.verticalAlign === VerticalTextAlignment.BOTTOM as number) {
                // BOTTOM
                layout.letterOffsetY -= blank;
            } else {
                // CENTER:
                layout.letterOffsetY -= blank / 2;
            }
        }
    }

    // How much of the line height of the style a line takes in SHRINK. A bitmap font whose text needs the bidi rules
    // or the shaping follows the size its letters were shrunk to; ordinary text keeps the line height of the tiles,
    // as it did before the rtl-text work. A letter in the letter atlas is drawn at the size of the style times the
    // scale of the view, and the scale of the view is shared out again here: without it a line is taken for shorter
    // than it is by as much as the view is scaled.
    private _getFontScale (style: TextStyle, layout: TextLayout): number {
        if (layout.overFlow !== (Overflow.SHRINK as number)) {
            return 1;
        }
        if (style.fntConfig != null) {
            if (RTL_ENABLED && this._rtl !== null && this._rtl.active) {
                return style.fontSize > 0 ? style.bmfontScale * style.originFontSize * this._fontScale / style.fontSize : 0;
            }
            return style.bmfontScale;
        }

        return style.bmfontScale * this._fontScale;
    }

    private _isVerticalClamp (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        process: TextProcessing,
    ): boolean {
        if (layout.textDesiredHeight > outputLayoutData.nodeContentSize.height) {
            return true;
        } else {
            return false;
        }
    }

    private _isHorizontalClamp (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        process: TextProcessing,
    ): boolean {
        let letterClamp = false;
        const _string = inputString;
        const _length = getSymbolLength(_string);
        for (let ctr = 0, l = _length; ctr < l; ++ctr) {
            const letterInfo = process._lettersInfo[ctr];
            if (letterInfo.valid) {
                // the letter is drawn with the tile its key names, which may not be the one of its text: a bracket
                // of a run that reads right to left is drawn mirrored
                const letterDef = shareLabelInfo.fontAtlas!.getLetter(letterInfo.hash);
                if (!letterDef || !letterDef.valid) {
                    continue;
                }

                const px = letterInfo.x + letterDef.w * style.bmfontScale;
                const lineIndex = letterInfo.line;
                if (layout.textWidthTemp > 0) {
                    const { nodeContentSize } = outputLayoutData;
                    if (!layout.wrapping) {
                        if (px > nodeContentSize.width) {
                            letterClamp = true;
                            break;
                        }
                    } else {
                        const wordWidth = layout.linesWidth[lineIndex];
                        if (wordWidth > nodeContentSize.width && (px > nodeContentSize.width || px < 0)) {
                            letterClamp = true;
                            break;
                        }
                    }
                }
            }
        }

        return letterClamp;
    }

    private _isHorizontalNeedShrink (layout: TextLayout, outputLayoutData: TextOutputLayoutData): boolean {
        let wordWidth = 0;
        for (let ctr = 0, l = layout.linesWidth.length; ctr < l; ++ctr) {
            wordWidth = layout.linesWidth[ctr];
            if (wordWidth > outputLayoutData.nodeContentSize.width) return true;
        }
        return false;
    }

    private _shrinkLabelToContentSize (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        lambda: (style: TextStyle, layout: TextLayout, outputLayoutData: TextOutputLayoutData,
            inputString: string, process: TextProcessing) => boolean,
    ): void {
        const fontSize = style.actualFontSize;

        let left = 0;
        let right = fontSize | 0;
        let mid = 0;
        while (left < right) {
            mid = (left + right + 1) >> 1;

            const newFontSize = mid;
            if (newFontSize <= 0) {
                break;
            }

            style.bmfontScale = newFontSize / (style.originFontSize * this._fontScale);

            this._multilineTextWrap(style, layout, outputLayoutData, inputString, this._getFirstWordLen);

            this._computeAlignmentOffset(style, layout, outputLayoutData);

            if (lambda(style, layout, outputLayoutData, inputString, this)) {
                right = mid - 1;
            } else {
                left = mid;
            }
        }

        if (left >= 0) {
            this._scaleFontSizeDown(style, layout, outputLayoutData, inputString, left);
        }
    }

    private _scaleFontSizeDown (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        inputString: string,
        fontSize: number,
    ): void {
        let shouldUpdateContent = true;
        if (!fontSize) {
            fontSize = 0.1;
            shouldUpdateContent = false;
        }
        style.actualFontSize = fontSize;

        if (shouldUpdateContent) {
            this._updateFontScale(style);
            this._multilineTextWrap(style, layout, outputLayoutData, inputString, this._getFirstWordLen);
        }
    }

    private _updateQuads (
        style: TextStyle,
        layout: TextLayout,
        outputLayoutData: TextOutputLayoutData,
        outputRenderData: TextOutputRenderData,
        inputString: string,
        callback,
    ): boolean {
        const fontAtlas = shareLabelInfo.fontAtlas!;
        const texture =  style.spriteFrame ? style.spriteFrame.texture : fontAtlas.getTexture();
        const { nodeContentSize } = outputLayoutData;

        const appX = outputRenderData.uiTransAnchorX * nodeContentSize.width;
        const appY = outputRenderData.uiTransAnchorY * nodeContentSize.height;

        const ret = true;
        const _length = getSymbolLength(inputString);
        for (let ctr = 0, l = _length; ctr < l; ++ctr) {
            const letterInfo = this._lettersInfo[ctr];
            if (!letterInfo.valid) { continue; }
            const letterDef = fontAtlas.getLetter(letterInfo.hash);
            if (!letterDef) {
                warnID(16353);
                continue;
            }

            const tmpRect = this._tmpRect;
            tmpRect.height = letterDef.h;
            tmpRect.width = letterDef.w;
            tmpRect.x = letterDef.u;
            tmpRect.y = letterDef.v;

            let py = letterInfo.y + layout.letterOffsetY;

            if (layout.textHeightTemp > 0) {
                if (py > layout.tailoredTopY) {
                    const clipTop = py - layout.tailoredTopY;
                    tmpRect.y += clipTop / style.bmfontScale;
                    tmpRect.height -= clipTop / style.bmfontScale;
                    py -= clipTop;
                }

                if ((py - tmpRect.height * style.bmfontScale < layout.tailoredBottomY) && layout.overFlow === Overflow.CLAMP as number) {
                    tmpRect.height = (py < layout.tailoredBottomY) ? 0 : (py - layout.tailoredBottomY) / style.bmfontScale;
                }
            }

            const lineIndex = letterInfo.line;
            let letterPositionX = letterInfo.x + layout.linesOffsetX[lineIndex];
            if (layout.textWidthTemp > 0 && layout.overFlow === Overflow.CLAMP as number) {
                // Intersect in node space, then convert the visible interval back to atlas pixels.
                // Do this before _determineRect applies trimming and rotation.
                const scale = style.bmfontScale;
                const left = Math.max(letterPositionX, 0);
                const right = Math.min(letterPositionX + letterDef.w * scale, nodeContentSize.width);
                if (right <= left || scale <= 0) {
                    continue;
                }
                tmpRect.x += (left - letterPositionX) / scale;
                tmpRect.width = (right - left) / scale;
                letterPositionX = left;
            }

            if (tmpRect.height > 0 && tmpRect.width > 0) {
                const isRotated = this._determineRect(style);
                const offset = outputRenderData.quadCount;
                outputRenderData.quadCount += 4; // Hard Code
                this.updateQuatCount(outputRenderData);
                callback(style, outputLayoutData, outputRenderData, offset, texture, tmpRect, isRotated, letterPositionX - appX, py - appY);
            }
        }
        return ret;
    }

    private _determineRect (style: TextStyle): boolean {
        const _spriteFrame = style.spriteFrame;
        if (!_spriteFrame) return false; // for char mode
        const isRotated = _spriteFrame.isRotated();

        const originalSize = _spriteFrame.getOriginalSize();
        const rect = _spriteFrame.getRect();
        const offset = _spriteFrame.getOffset();
        const trimmedLeft = offset.x + (originalSize.width - rect.width) / 2;
        const trimmedTop = offset.y - (originalSize.height - rect.height) / 2;
        const tmpRect = this._tmpRect;
        if (!isRotated) {
            tmpRect.x += (rect.x - trimmedLeft);
            tmpRect.y += (rect.y + trimmedTop);
        } else {
            const originalX = tmpRect.x;
            tmpRect.x = rect.x + rect.height - tmpRect.y - tmpRect.height - trimmedTop;
            tmpRect.y = originalX + rect.y - trimmedLeft;
            if (tmpRect.y < 0) {
                tmpRect.height += trimmedTop;
            }
        }

        return isRotated;
    }

    // -------------------- Multiple Quad Mode Part --------------------
}

TextProcessing.instance = new TextProcessing();
