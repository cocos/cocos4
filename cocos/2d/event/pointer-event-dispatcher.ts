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

import { USE_WORLD_UI } from '../world-ui/feature';
import { alreadyScrolled, prepareWorldTarget, recordSharedClaim, withWorldPointer, worldTargets } from '../world-ui/picking';
import { hasWorldSurfaces, setWorldTouchCancel, worldSurfaceOf } from '../world-ui/surface';
import { Node } from '../../scene-graph/node';
import { NodeEventType } from '../../scene-graph/node-event';
import { Input, input } from '../../input';
import { Event, EventMouse, EventTouch } from '../../input/types';
import { DispatcherEventType, NodeEventProcessor } from '../../scene-graph/node-event-processor';
import { CCObjectFlags, js } from '../../core';
import { InputEventType } from '../../input/types/event-enum';
import { EventDispatcherPriority, IEventDispatcher } from '../../input/input';

const mouseEvents = [
    InputEventType.MOUSE_DOWN,
    InputEventType.MOUSE_MOVE,
    InputEventType.MOUSE_UP,
    InputEventType.MOUSE_WHEEL,
    InputEventType.MOUSE_LEAVE,
    InputEventType.MOUSE_ENTER,
];
const touchEvents = [
    InputEventType.TOUCH_START,
    InputEventType.TOUCH_MOVE,
    InputEventType.TOUCH_END,
    InputEventType.TOUCH_CANCEL,
];
const isDestroy = (node: Node): boolean => !!((node._objFlags & CCObjectFlags.Destroying) || (node._objFlags & CCObjectFlags.Destroyed));

interface PendingEvent {
    processor: NodeEventProcessor | null;
    event: EventTouch | EventMouse;
}

class PointerEventDispatcher implements IEventDispatcher {
    public priority: EventDispatcherPriority = EventDispatcherPriority.UI;

    private _isListDirty = false;
    private _inDispatchCount = 0;
    private readonly _pointerEventProcessorList: NodeEventProcessor[] = [];
    private readonly _processorListToAdd: NodeEventProcessor[] = [];
    private readonly _processorListToRemove: NodeEventProcessor[] = [];
    private readonly _touchTargets = NodeEventProcessor.touchTargets;
    private readonly _pendingEvents: PendingEvent[] = [];
    private _flushing = false;

    constructor () {
        input._registerEventDispatcher(this);
        if (USE_WORLD_UI) {
            // Disabling Canvas or changing space does not necessarily deactivate its node.
            setWorldTouchCancel((root): void => {
                const hovered = NodeEventProcessor.currentHovered;
                if (hovered?.node.isChildOf(root)) {
                    hovered._resetMouseHover();
                    if (hovered.isEnabled) {
                        this._pendingEvents.push({ processor: hovered, event: new EventMouse(NodeEventType.MOUSE_LEAVE, false) });
                    }
                }
                for (const target of this._touchTargets) {
                    if (target.node.isChildOf(root)) this._queueCancels(target);
                }
                this._flushPendingEvents();
            });
        }
        const callbacksInvoker = NodeEventProcessor.callbacksInvoker;
        callbacksInvoker.on(DispatcherEventType.ADD_POINTER_EVENT_PROCESSOR, this.addPointerEventProcessor, this);
        callbacksInvoker.on(DispatcherEventType.REMOVE_POINTER_EVENT_PROCESSOR, this.removePointerEventProcessor, this);
        callbacksInvoker.on(DispatcherEventType.MARK_LIST_DIRTY, this._markListDirty, this);
        callbacksInvoker.on(DispatcherEventType.SUBTREE_HIDDEN, this._onSubtreeHidden, this);
        callbacksInvoker.on(DispatcherEventType.SUBTREE_ACTIVATION_CHANGING, this._onSubtreeActivationChanging, this);
    }

    // #region Event dispatch

    onThrowException (): void {
        // dispatchEvent unwinds nested dispatches in its finally block.
    }

    public dispatchEvent (event: Event): boolean {
        const type = event.type as Input.EventType;
        this._inDispatchCount++;
        try {
            if (USE_WORLD_UI && hasWorldSurfaces()) {
                if (touchEvents.includes(type)) {
                    const touch = event as EventTouch;
                    return withWorldPointer(touch, () => this.dispatchEventTouch(touch));
                }
                if (mouseEvents.includes(type)) {
                    return withWorldPointer(undefined, () => this.dispatchEventMouse(event as EventMouse));
                }
            }
            if (touchEvents.includes(type)) return this.dispatchEventTouch(event as EventTouch);
            if (mouseEvents.includes(type)) return this.dispatchEventMouse(event as EventMouse);
            return true;
        } finally {
            if (--this._inDispatchCount === 0) {
                this._updatePointerEventProcessorList();
                this._flushPendingEvents();
            }
        }
    }

    private dispatchEventMouse (event: EventMouse): boolean {
        this._sortPointerEventProcessorList();
        const isWindowEvent = event.type === InputEventType.MOUSE_LEAVE || event.type === InputEventType.MOUSE_ENTER;
        let propagate = true;
        const list = USE_WORLD_UI && hasWorldSurfaces()
            ? worldTargets(this._pointerEventProcessorList, event) : this._pointerEventProcessorList;
        const length = list.length;
        for (let i = 0; i < length; ++i) {
            if (USE_WORLD_UI) prepareWorldTarget(list, i);
            const processor = list[i];
            if (processor.isEnabled && processor.shouldHandleEventMouse
                && (isWindowEvent || processor.node.visibleInHierarchy)
                && processor._handleEventMouse(event)) {
                propagate = false;
                if (!event.preventSwallow) break;
                event.preventSwallow = false;
            }
        }
        return propagate;
    }

    private dispatchEventTouch (event: EventTouch): boolean {
        const type = event.type;
        const start = type === InputEventType.TOUCH_START;
        if (!start && !this._touchTargets.size) return true;
        this._sortPointerEventProcessorList();

        const id = event.touch!.getID();
        const ending = type === InputEventType.TOUCH_END || type === InputEventType.TOUCH_CANCEL
            ? this._collectEndingTargets(id) : null;

        let propagate = true;
        const list = USE_WORLD_UI && hasWorldSurfaces()
            ? worldTargets(this._pointerEventProcessorList, event) : this._pointerEventProcessorList;
        try {
            for (let i = 0; i < list.length; ++i) {
                if (USE_WORLD_UI && start) prepareWorldTarget(list, i);
                const processor = list[i];
                if (ending) {
                    if (!ending.size) break;
                    if (!ending.delete(processor) || !processor._finishTouch(id)) continue;
                } else if (!start && processor._getTouch(id)?.state !== 'active') continue;
                if (!processor.isEnabled || !processor.shouldHandleEventTouch || !processor.node.visibleInHierarchy) continue;
                if (USE_WORLD_UI && !start && !ending && alreadyScrolled(processor)) continue;
                const handled = processor._handleEventTouch(event);
                // An end outside one target is a cancel only for that target.
                event.type = type;
                if (start && !handled) continue;
                if (USE_WORLD_UI && start && !propagate && list !== this._pointerEventProcessorList) {
                    recordSharedClaim(event.touch!, list, i);
                }
                propagate = false;
                if (!event.preventSwallow) break;
                event.preventSwallow = false;
            }
        } finally {
            event.type = type;
            // Swallowed events and removed listeners can leave claims undispatched.
            if (ending) {
                for (const target of ending) target._finishTouch(id);
            }
        }
        return propagate;
    }

    private _collectEndingTargets (id: number): Set<NodeEventProcessor> {
        // Keep a nested END/CANCEL or a new START with the same ID separate from this dispatch.
        const ending = new Set<NodeEventProcessor>();
        for (const target of this._touchTargets) {
            const claim = target._getTouch(id);
            if (claim?.state === 'active') {
                claim.state = 'ending';
                ending.add(target);
            }
        }
        return ending;
    }

    // #endregion Event dispatch

    // #region Pointer listeners

    private addPointerEventProcessor (processor: NodeEventProcessor): void {
        const list = this._inDispatchCount ? this._processorListToAdd : this._pointerEventProcessorList;
        if (!list.includes(processor)) {
            list.push(processor);
            this._isListDirty = true;
        }
    }

    private removePointerEventProcessor (processor: NodeEventProcessor): void {
        if (this._inDispatchCount) {
            if (!this._processorListToRemove.includes(processor)) this._processorListToRemove.push(processor);
            return;
        }

        // once() may have installed a replacement before the outer dispatch finished.
        if (!processor.shouldHandleEventMouse) processor._resetMouseHover();
        if (!processor.shouldHandleEventTouch && !processor.shouldHandleEventMouse) {
            js.array.remove(this._pointerEventProcessorList, processor);
            this._isListDirty = true;
        }
    }

    private _updatePointerEventProcessorList (): void {
        if (!this._processorListToAdd.length && !this._processorListToRemove.length) return;
        for (const processor of this._processorListToAdd) this.addPointerEventProcessor(processor);
        for (const processor of this._processorListToRemove) this.removePointerEventProcessor(processor);
        this._processorListToAdd.length = this._processorListToRemove.length = 0;
    }

    // #endregion Pointer listeners

    // #region Node lifecycle

    private _onSubtreeHidden (): void {
        const hovered = NodeEventProcessor.currentHovered;
        if (!hovered && !this._touchTargets.size) return;

        // Detach hidden targets in claim order before any cancel callbacks run.
        for (const target of this._touchTargets) {
            if (!target.node.visibleInHierarchy) this._queueCancels(target);
        }
        if (hovered && !hovered.node.visibleInHierarchy) {
            hovered._resetMouseHover();
            this._pendingEvents.push({ processor: hovered, event: new EventMouse(NodeEventType.MOUSE_LEAVE, false) });
        }
        this._flushPendingEvents();
    }

    private _queueCancels (processor: NodeEventProcessor): void {
        for (const claim of processor._takeTouches()!) {
            this._pendingEvents.push({ processor, event: processor._createTouchCancel(claim) });
        }
    }

    private _flushPendingEvents (): void {
        const pending = this._pendingEvents;
        if (!pending.length || this._inDispatchCount || this._flushing) return;

        // Callbacks can hide more targets. Append to this queue instead of recursing.
        this._flushing = true;
        try {
            for (const { processor, event } of pending) processor?.dispatchEvent(event);
        } finally {
            pending.length = 0;
            this._flushing = false;
        }
    }

    private _onSubtreeActivationChanging (root: Node, active: boolean): void {
        if (active) {
            // A recycled node must not receive the previous owner's queued events.
            for (const item of this._pendingEvents) {
                if (item.processor?.node.isChildOf(root)) item.processor = null;
            }
        } else {
            const hovered = NodeEventProcessor.currentHovered;
            if (!hovered && !this._touchTargets.size) return;
            // Reparenting into a hidden subtree still needs its LEAVE and CANCEL.
            if (!root.visibleInHierarchy) return;
            if (hovered?.node.isChildOf(root)) hovered._resetMouseHover();

            // Keep the local touch records for destroy().
            for (const target of this._touchTargets) {
                if (USE_WORLD_UI && hasWorldSurfaces()) {
                    // The Canvas will detach in onDisable, after the active claims are retired.
                    const surface = worldSurfaceOf(target.node);
                    if (surface?.root.node.isChildOf(root)) {
                        this._queueCancels(target);
                        continue;
                    }
                }
                if (target.node.isChildOf(root)) this._touchTargets.delete(target);
            }
            if (USE_WORLD_UI && hasWorldSurfaces()) this._flushPendingEvents();
        }
    }

    // #endregion Node lifecycle

    // #region Dispatch priority

    private _sortPointerEventProcessorList (): void {
        // Nested dispatch must not reorder the list being iterated by its caller.
        if (!this._isListDirty || this._inDispatchCount > 1) return;
        for (const processor of this._pointerEventProcessorList) {
            processor.cachedCameraPriority = processor.node._getUITransformComp()?.cameraPriority ?? 0;
        }
        this._pointerEventProcessorList.sort(this._sortByPriority);
        this._isListDirty = false;
    }

    private _sortByPriority (p1: NodeEventProcessor, p2: NodeEventProcessor): number {
        const node1: Node = p1.node;
        const node2: Node = p2.node;
        if (!p2 || !node2 || isDestroy(node2) || !node2.activeInHierarchy || !node2._getUITransformComp()) {
            return -1;
        } else if (!p1 || !node1 || isDestroy(node1) || !node1.activeInHierarchy || !node1._getUITransformComp()) {
            return 1;
        }

        if (p1.cachedCameraPriority !== p2.cachedCameraPriority) {
            return p2.cachedCameraPriority - p1.cachedCameraPriority;
        }
        let n1: Node | null = node1;
        let n2: Node | null = node2;
        let ex = false;
        while (n1!.parent?.uuid !== n2!.parent?.uuid) {
            n1 = n1?.parent?.parent === null ? (ex = true) && node2 : n1 && n1.parent;
            n2 = n2?.parent?.parent === null ? (ex = true) && node1 : n2 && n2.parent;
        }

        if (n1!.uuid === n2!.uuid) {
            if (n1!.uuid === node2.uuid) {
                return -1;
            }
            if (n1!.uuid === node1.uuid) {
                return 1;
            }
        }

        const priority1 = n1 ? n1.siblingIndex : 0;
        const priority2 = n2 ? n2.siblingIndex : 0;

        return ex ? priority1 - priority2 : priority2 - priority1;
    }

    private _markListDirty (): void {
        this._isListDirty = true;
    }

    // #endregion Dispatch priority
}

export const pointerEventDispatcher = new PointerEventDispatcher();
