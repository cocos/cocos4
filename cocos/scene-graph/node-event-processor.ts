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

import { CallbacksInvoker } from '../core/event/callbacks-invoker';
import { input } from '../input/input';
import { Event, EventMouse, EventTouch, Touch } from '../input/types';
import { Vec2 } from '../core/math/vec2';
import type { Node } from './node';
import { cclegacy } from '../core/global-exports';
import { Component } from './component';
import { USE_WORLD_UI } from '../2d/world-ui/feature';
import { captureWorldTouch, clearWorldHits } from '../2d/world-ui/picking';
import { NodeEventType } from './node-event';
import { InputEventType, SystemEventTypeUnion } from '../input/types/event-enum';
import { Pool, js } from '../core';

const _arrayPool = new Pool((): Array<Node> => new Array<Node>(16), 3);
let _currentHovered: Node | null = null;
const pos = new Vec2();

interface ClaimedTouch {
    touch: Touch;
    windowId: number;
    state: 'starting' | 'active' | 'ending';
}

const _touchEvents = [
    NodeEventType.TOUCH_START,
    NodeEventType.TOUCH_MOVE,
    NodeEventType.TOUCH_END,
    NodeEventType.TOUCH_CANCEL,
];

const _mouseEvents = [
    NodeEventType.MOUSE_DOWN,
    NodeEventType.MOUSE_ENTER,
    NodeEventType.MOUSE_MOVE,
    NodeEventType.MOUSE_LEAVE,
    NodeEventType.MOUSE_UP,
    NodeEventType.MOUSE_WHEEL,
];

export interface IMask {
    index: number;
    comp: Component;
}

export enum DispatcherEventType {
    ADD_POINTER_EVENT_PROCESSOR,
    REMOVE_POINTER_EVENT_PROCESSOR,
    MARK_LIST_DIRTY,
    SUBTREE_HIDDEN,
    SUBTREE_ACTIVATION_CHANGING,
}

const globalCallbacksInvoker = new CallbacksInvoker<DispatcherEventType>();

/**
 * @en The event processor for Node
 * @zh 节点事件类。
 */
export class NodeEventProcessor {
    /**
     * @internal
     */
    public static _maskComp: Constructor<Component> | null = null;
    /**
     * @internal
     */
    public static callbacksInvoker = globalCallbacksInvoker;

    /**
     * Whether the node event is enabled
     */
    public get isEnabled (): boolean {
        return this._isEnabled;
    }

    /** @internal Only processors with active gestures participate in subtree visibility checks. */
    public static readonly touchTargets = new Set<NodeEventProcessor>();

    /** @internal */
    public static get currentHovered (): NodeEventProcessor | null {
        return _currentHovered?.eventProcessor ?? null;
    }

    /**
     * The masks in the parent chain of the node
     */
    public maskList: IMask[] | null = null;

    /**
     * To cache camera priority.
     */
    public cachedCameraPriority = 0;

    /**
     * To record whether the mouse move in at the previous mouse event.
     */
    public get previousMouseIn (): boolean {
        return _currentHovered === this._node;
    }

    /**
     * The owner of node event processor.
     */
    public get node (): Node {
        return this._node;
    }

    /**
     * Target in bubbling phase.
     */
    public bubblingTarget: CallbacksInvoker<SystemEventTypeUnion> | null = null;

    /**
     * Target in capturing phase.
     */
    public capturingTarget: CallbacksInvoker<SystemEventTypeUnion> | null = null;

    /**
     * Whether the node has registered the mouse event callback
     */
    public shouldHandleEventMouse = false;
    /**
     * Whether the node has registered the touch event callback
     */
    public shouldHandleEventTouch = false;

    private _touches?: ClaimedTouch[];
    private _isEnabled = false;
    private declare _node: Node;
    // Indicate whether the mouse leaves window(only support one window). If it is
    // true, then will not continue dispatching mouse events, such as mouse move events.
    // Tested on macOS, mouse move events will be triggered once even mouse leaves the window.
    private _isMouseLeaveWindow = false;

    constructor (node: Node) {
        this._node = node;
    }

    /**
     * Set enable state of the node event processor
     * @param value Enable state
     * @param recursive Recursively set the state or not
     * @returns void
     */
    public setEnabled (value: boolean, recursive = false): void {
        if (this._isEnabled === value) {
            return;
        }
        this._isEnabled = value;
        const node = this.node;
        const children = node.children;
        if (value) {
            // Inactive nodes retain touches only for destroy(), never for reuse.
            if (this._touches && !NodeEventProcessor.touchTargets.has(this)) this._touches.length = 0;
            this._attachMask();
        }
        globalCallbacksInvoker.emit(DispatcherEventType.MARK_LIST_DIRTY);
        if (recursive && children.length > 0) {
            for (let i = 0; i < children.length; ++i) {
                const child = children[i];
                child.eventProcessor.setEnabled(value, true);
            }
        }
    }

    public reattach (): void {
        this.node.walk((node) => {
            const eventProcessor = node.eventProcessor;
            // NOTE: When reattaching the current node, the masks of all its descendants need to be recalculated
            const currentMaskList = eventProcessor._searchComponentsInParent(NodeEventProcessor._maskComp);
            eventProcessor.maskList = currentMaskList;
        });
    }

    /**
     * @internal
     */
    public _resetMouseHover (): void {
        if (_currentHovered === this._node) {
            _currentHovered = null;
        }
    }

    public destroy (): void {
        this._resetMouseHover();
        this._isEnabled = false;
        this.shouldHandleEventTouch = this.shouldHandleEventMouse = false;
        if (this.capturingTarget) this.capturingTarget.clear();
        if (this.bubblingTarget) this.bubblingTarget.clear();
        globalCallbacksInvoker.emit(DispatcherEventType.REMOVE_POINTER_EVENT_PROCESSOR, this);
        const touches = this._takeTouches();
        if (touches) {
            for (const claim of touches) this.dispatchEvent(this._createTouchCancel(claim));
        }
    }

    public on (type: NodeEventType, callback: AnyFunction, target?: unknown, useCapture?: boolean): AnyFunction {
        return this._getInvokerForListener(type, useCapture).on(type, callback, target);
    }

    public once (type: NodeEventType, callback: AnyFunction, target?: unknown, useCapture?: boolean): AnyFunction {
        return this._getInvokerForListener(type, useCapture).on(type, callback, target, true);
    }

    public off (type: NodeEventType, callback?: AnyFunction, target?: unknown, useCapture?: boolean): void {
        const invoker = useCapture ? this.capturingTarget : this.bubblingTarget;
        invoker?.off(type, callback, target);
    }

    public targetOff (target: unknown): void {
        this.capturingTarget?.removeAll(target);
        this.bubblingTarget?.removeAll(target);

        this._onListenerRemoved();
    }

    private _onListenerRemoved (): void {
        const lostTouch = this.shouldHandleEventTouch && !this._hasListeners(_touchEvents);
        const lostMouse = this.shouldHandleEventMouse && !this._hasListeners(_mouseEvents);
        if (!lostTouch && !lostMouse) return;
        if (lostMouse) this.shouldHandleEventMouse = false;
        if (lostTouch) this.shouldHandleEventTouch = false;
        globalCallbacksInvoker.emit(DispatcherEventType.REMOVE_POINTER_EVENT_PROCESSOR, this);
    }

    public emit (type: SystemEventTypeUnion, arg0?: any, arg1?: any, arg2?: any, arg3?: any, arg4?: any): void {
        this.bubblingTarget?.emit(type, arg0, arg1, arg2, arg3, arg4);
    }

    public dispatchEvent (event: Event): void {
        const owner = this.node;
        let target: Node;
        let i = 0;
        event.target = owner;

        // Event.CAPTURING_PHASE
        const cachedArray = _arrayPool.alloc();
        cachedArray.length = 0;
        this.getCapturingTargets(event.type, cachedArray);
        // capturing
        event.eventPhase = 1;
        for (i = cachedArray.length - 1; i >= 0; --i) {
            target = cachedArray[i];
            if (target.eventProcessor.capturingTarget) {
                event.currentTarget = target;
                // fire event
                target.eventProcessor.capturingTarget.emit(event.type, event, cachedArray);
                // check if propagation stopped
                if (event.propagationStopped) {
                    _arrayPool.free(cachedArray);
                    return;
                }
            }
        }

        // Event.AT_TARGET
        // checks if destroyed in capturing callbacks
        event.eventPhase = 2;
        event.currentTarget = owner;
        if (this.capturingTarget) {
            this.capturingTarget.emit(event.type, event);
        }
        if (!event.propagationImmediateStopped && this.bubblingTarget) {
            this.bubblingTarget.emit(event.type, event);
        }

        if (!event.propagationStopped && event.bubbles) {
            // Event.BUBBLING_PHASE
            cachedArray.length = 0;
            this.getBubblingTargets(event.type, cachedArray);
            // propagate
            event.eventPhase = 3;
            for (i = 0; i < cachedArray.length; ++i) {
                target = cachedArray[i];
                if (target.eventProcessor.bubblingTarget) {
                    event.currentTarget = target;
                    // fire event
                    target.eventProcessor.bubblingTarget.emit(event.type, event);
                    // check if propagation stopped
                    if (event.propagationStopped) {
                        _arrayPool.free(cachedArray);
                        return;
                    }
                }
            }
        }

        _arrayPool.free(cachedArray);
    }

    public hasEventListener (type: SystemEventTypeUnion, callback?: AnyFunction, target?: unknown): boolean {
        let has = false;
        if (this.bubblingTarget) {
            has = this.bubblingTarget.hasEventListener(type, callback, target);
        }
        if (!has && this.capturingTarget) {
            has = this.capturingTarget.hasEventListener(type, callback, target);
        }
        return has;
    }

    /**
     * @zh
     * 获得所提供的事件类型在目标捕获阶段监听的所有目标。
     * 捕获阶段包括从根节点到目标节点的过程。
     * 结果保存在数组参数中，并且必须从子节点排序到父节点。
     *
     * @param type - 一个监听事件类型的字符串。
     * @param array - 接收目标的数组。
     */
    public getCapturingTargets (type: string, targets: Node[]): void {
        let parent = this._node.parent;
        while (parent) {
            if (parent.eventProcessor.capturingTarget?.hasEventListener(type)) {
                targets.push(parent);
            }
            parent = parent.parent;
        }
    }

    /**
     * @zh
     * 获得所提供的事件类型在目标冒泡阶段监听的所有目标。
     * 冒泡阶段目标节点到根节点的过程。
     * 结果保存在数组参数中，并且必须从子节点排序到父节点。
     *
     * @param type - 一个监听事件类型的字符串。
     * @param array - 接收目标的数组。
     */
    public getBubblingTargets (type: string, targets: Node[]): void {
        let parent = this._node.parent;
        while (parent) {
            if (parent.eventProcessor.bubblingTarget?.hasEventListener(type)) {
                targets.push(parent);
            }
            parent = parent.parent;
        }
    }

    /** @internal */
    public onActivationChanging (active: boolean): void {
        globalCallbacksInvoker.emit(DispatcherEventType.SUBTREE_ACTIVATION_CHANGING, this._node, active);
    }

    public onUpdatingSiblingIndex (): void {
        globalCallbacksInvoker.emit(DispatcherEventType.MARK_LIST_DIRTY);
    }

    private _searchComponentsInParent<T extends Component> (ctor: Constructor<T> | null): IMask[] | null {
        const node = this.node;
        if (ctor) {
            let index = 0;
            let list: IMask[] = [];
            for (let curr: Node | null = node; curr && cclegacy.Node.isNode(curr); curr = curr.parent, ++index) {
                const comp = curr.getComponent(ctor);
                if (comp) {
                    const next = {
                        index,
                        comp,
                    };

                    if (list) {
                        list.push(next);
                    } else {
                        list = [next];
                    }
                }
            }

            return list.length > 0 ? list : null;
        }

        return null;
    }

    private _attachMask (): void {
        this.maskList = this._searchComponentsInParent(NodeEventProcessor._maskComp);
    }

    private _hasListeners (types: NodeEventType[]): boolean {
        for (const type of types) {
            if (this.hasEventListener(type)) return true;
        }
        return false;
    }

    private _getInvokerForListener (type: NodeEventType, useCapture?: boolean): CallbacksInvoker<SystemEventTypeUnion> {
        const registered = this.shouldHandleEventTouch || this.shouldHandleEventMouse;
        if (_touchEvents.includes(type)) {
            this.shouldHandleEventTouch = true;
        } else if (_mouseEvents.includes(type)) {
            this.shouldHandleEventMouse = true;
        }
        if (!registered && (this.shouldHandleEventTouch || this.shouldHandleEventMouse)) {
            globalCallbacksInvoker.emit(DispatcherEventType.ADD_POINTER_EVENT_PROCESSOR, this);
        }
        if (useCapture) return this.capturingTarget ??= this._newCallbacksInvoker();
        return this.bubblingTarget ??= this._newCallbacksInvoker();
    }

    // Observe implicit removals by once() as well as explicit off() calls.
    private _newCallbacksInvoker (): CallbacksInvoker<SystemEventTypeUnion> {
        const callbacksInvoker = new CallbacksInvoker<SystemEventTypeUnion>();
        callbacksInvoker._registerOffCallback(() => this._onListenerRemoved());
        return callbacksInvoker;
    }

    // #region handle mouse event

    /**
     * @engineInternal
     * @mangle
     */
    public _handleEventMouse (eventMouse: EventMouse): boolean {
        switch (eventMouse.type) {
        case InputEventType.MOUSE_DOWN:
            return this._handleMouseDown(eventMouse);
        case InputEventType.MOUSE_MOVE:
            try {
                return this._handleMouseMove(eventMouse);
            } finally {
                // ENTER or LEAVE callbacks can hide a target before the move reaches the next layer.
                eventMouse.type = InputEventType.MOUSE_MOVE;
            }
        case InputEventType.MOUSE_UP:
            return this._handleMouseUp(eventMouse);
        case InputEventType.MOUSE_WHEEL:
            return this._handleMouseWheel(eventMouse);
        case InputEventType.MOUSE_LEAVE:
            return this._handleMouseLeave(eventMouse);
        case InputEventType.MOUSE_ENTER:
            return this._handleMouseEnter(eventMouse);
        default:
            return false;
        }
    }

    private _handleMouseDown (event: EventMouse): boolean {
        const node = this._node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp) {
            return false;
        }

        event.getLocation(pos);

        if (uiTransformComp.hitTest(pos, event.windowId)) {
            if (USE_WORLD_UI) clearWorldHits();
            event.type = NodeEventType.MOUSE_DOWN;
            event.bubbles = true;
            node.dispatchEvent(event);
            event.propagationStopped = true;
            return true;
        }
        return false;
    }

    private _handleMouseMove (event: EventMouse): boolean {
        const node = this._node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp || this._isMouseLeaveWindow) {
            return false;
        }

        event.getLocation(pos);

        const hit = uiTransformComp.hitTest(pos, event.windowId);
        if (USE_WORLD_UI && (hit || this.previousMouseIn)) clearWorldHits();
        if (hit) {
            if (!this.previousMouseIn) {
                // Fix issue when hover node switched, previous hovered node won't get MOUSE_LEAVE notification
                if (_currentHovered) {
                    const previous = _currentHovered;
                    previous.eventProcessor._resetMouseHover();
                    event.type = NodeEventType.MOUSE_LEAVE;
                    previous.dispatchEvent(event);
                }
                if (!node.visibleInHierarchy) {
                    return false;
                }
                _currentHovered = node;
                event.type = NodeEventType.MOUSE_ENTER;
                node.dispatchEvent(event);
                if (!this.previousMouseIn) {
                    // The node was hidden in the MOUSE_ENTER callback.
                    return true;
                }
            }
            event.type = NodeEventType.MOUSE_MOVE;
            event.bubbles = true;
            node.dispatchEvent(event);
            event.propagationStopped = true;
            return true;
        } else if (this.previousMouseIn) {
            this._resetMouseHover();
            event.type = NodeEventType.MOUSE_LEAVE;
            node.dispatchEvent(event);
        }
        return false;
    }

    private _handleMouseUp (event: EventMouse): boolean {
        const node = this._node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp) {
            return false;
        }

        event.getLocation(pos);

        if (uiTransformComp.hitTest(pos, event.windowId)) {
            if (USE_WORLD_UI) clearWorldHits();
            event.type = NodeEventType.MOUSE_UP;
            event.bubbles = true;
            node.dispatchEvent(event);
            event.propagationStopped = true;
            return true;
        }
        return false;
    }

    private _handleMouseWheel (event: EventMouse): boolean {
        const node = this._node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp) {
            return false;
        }

        event.getLocation(pos);

        if (uiTransformComp.hitTest(pos, event.windowId)) {
            if (USE_WORLD_UI) clearWorldHits();
            event.type = NodeEventType.MOUSE_WHEEL;
            event.bubbles = true;
            node.dispatchEvent(event);
            // event.propagationStopped = true;
            event.propagationStopped = true;
            return true;
        }
        return false;
    }

    private _handleMouseLeave (event: EventMouse): boolean {
        this._isMouseLeaveWindow = true;
        if (this.previousMouseIn) {
            this._resetMouseHover();
            event.type = NodeEventType.MOUSE_LEAVE;
            this._node.dispatchEvent(event);
        }
        return false;
    }

    private _handleMouseEnter (event: EventMouse): boolean {
        this._isMouseLeaveWindow = false;
        return false;
    }

    // #endregion handle mouse event

    // #region handle touch event

    /** @deprecated Use the touch ID on the event. */
    public get claimedTouchIdList (): number[] {
        return NodeEventProcessor.touchTargets.has(this) ? this._touches!.map((claim) => claim.touch.getID()) : [];
    }

    /** @internal */
    public _getTouch (id: number): ClaimedTouch | undefined {
        const touches = this._touches;
        if (touches?.length && NodeEventProcessor.touchTargets.has(this)) {
            for (let i = 0; i < touches.length; ++i) {
                if (touches[i].touch.getID() === id) return touches[i];
            }
        }
        return undefined;
    }

    /** @internal */
    public _finishTouch (id: number): boolean {
        const claim = this._getTouch(id);
        if (claim?.state !== 'ending') return false;
        this._releaseTouch(claim);
        return true;
    }

    /**
     * @internal
     * @mangle
     */
    public _releaseTouch (claim: ClaimedTouch): void {
        const touches = this._touches!;
        if (touches.length === 1) {
            touches.pop();
            NodeEventProcessor.touchTargets.delete(this);
        } else {
            js.array.remove(touches, claim);
        }
    }

    /** @internal Detach before invoking listeners so a callback can start a new gesture. */
    public _takeTouches (): ClaimedTouch[] | undefined {
        const touches = this._touches;
        this._touches = undefined;
        NodeEventProcessor.touchTargets.delete(this);
        return touches;
    }

    /** @internal */
    public _createTouchCancel ({ touch, windowId }: ClaimedTouch): EventTouch {
        const cancel = new EventTouch([touch], true, InputEventType.TOUCH_CANCEL, input.getAllTouches());
        cancel.touch = touch;
        cancel.windowId = windowId;
        return cancel;
    }

    /**
     * @engineInternal
     * @mangle
     */
    public _handleEventTouch (eventTouch: EventTouch): boolean | void {
        try {
            switch (eventTouch.type) {
            case InputEventType.TOUCH_START:
                return this._handleTouchStart(eventTouch);
            case InputEventType.TOUCH_MOVE:
                return this._handleTouchMove(eventTouch);
            case InputEventType.TOUCH_END:
                return this._handleTouchEnd(eventTouch);
            case InputEventType.TOUCH_CANCEL:
                return this._handleTouchCancel(eventTouch);
            default:
                return false;
            }
        } catch (err) {
            this._takeTouches();
            throw err;
        }
    }

    /**
     * @internal
     * @mangle
     */
    public _claimTouch (event: Pick<EventTouch, 'touch' | 'windowId'>): ClaimedTouch {
        const claim: ClaimedTouch = { touch: event.touch!, windowId: event.windowId, state: 'starting' };
        const touches = this._touches ??= [];
        if (touches.length) {
            // Discard retired touches or replace a nested gesture with the same ID.
            if (!NodeEventProcessor.touchTargets.has(this)) touches.length = 0;
            const previous = this._getTouch(claim.touch.getID());
            if (previous) js.array.remove(touches, previous);
        }
        touches.push(claim);
        NodeEventProcessor.touchTargets.add(this);
        return claim;
    }

    private _handleTouchStart (event: EventTouch): boolean {
        const node = this.node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp) {
            return false;
        }

        event.getLocation(pos);

        if (uiTransformComp.hitTest(pos, event.windowId)) {
            event.type = NodeEventType.TOUCH_START;
            event.bubbles = true;
            // Hiding during START captures the new finger before it can receive MOVE.
            const claim = this._claimTouch(event);
            if (USE_WORLD_UI) captureWorldTouch(node, pos, event.windowId, claim.touch);
            node.dispatchEvent(event);
            claim.state = 'active';
            if (!this.isEnabled && this._touches?.includes(claim)) {
                this._releaseTouch(claim);
                this.dispatchEvent(this._createTouchCancel(claim));
            }
            return true;
        }

        return false;
    }

    private _handleTouchMove (event: EventTouch): boolean {
        const node = this.node;
        if (!node || !node._getUITransformComp()) {
            return false;
        }

        event.type = NodeEventType.TOUCH_MOVE;
        event.bubbles = true;
        node.dispatchEvent(event);
        return true;
    }

    private _handleTouchEnd (event: EventTouch): void {
        const node = this.node;
        const uiTransformComp = node._getUITransformComp();
        if (!node || !uiTransformComp) {
            return;
        }

        event.getLocation(pos);

        if (uiTransformComp.hitTest(pos, event.windowId)) {
            event.type = NodeEventType.TOUCH_END;
        } else {
            event.type = NodeEventType.TOUCH_CANCEL;
        }
        event.bubbles = true;
        node.dispatchEvent(event);
    }

    private _handleTouchCancel (event: EventTouch): void {
        const node = this.node;
        if (!node || !node._getUITransformComp()) {
            return;
        }

        event.type = NodeEventType.TOUCH_CANCEL;
        event.bubbles = true;
        node.dispatchEvent(event);
    }

    // #endregion handle touch event
}

cclegacy.NodeEventProcessor = NodeEventProcessor;
