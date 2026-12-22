import { UITransform } from '../../cocos/2d';
import { pointerEventDispatcher } from '../../cocos/2d/event/pointer-event-dispatcher';
import { CCObject } from '../../cocos/core/data/object';
import { input } from '../../cocos/input';
import { EventMouse, EventTouch, Touch } from '../../cocos/input/types';
import { InputEventType } from '../../cocos/input/types/event-enum';
import { Node } from '../../cocos/scene-graph/node';
import { NodeEventType } from '../../cocos/scene-graph/node-event';
import { Button } from '../../cocos/ui/button';
import { director, NodePool, Scene } from '../../exports/base';

function createTouchEvent (touch: Touch, type: InputEventType, windowId = 0, allTouches?: Touch[]): EventTouch {
    const event = new EventTouch(
        [touch],
        false,
        type,
        allTouches ?? (type === InputEventType.TOUCH_END ? [] : [touch]),
    );
    event.touch = touch;
    event.windowId = windowId;
    return event;
}

function dispatchWindowMouse (type: InputEventType.MOUSE_LEAVE | InputEventType.MOUSE_ENTER): void {
    pointerEventDispatcher.dispatchEvent(new EventMouse(type, false));
}

describe('Pointer events and node visibility', () => {
    const targets: Node[] = [];

    function createTarget (hit = true): Node {
        const node = new Node();
        jest.spyOn(node.addComponent(UITransform), 'hitTest').mockReturnValue(hit);
        node.eventProcessor.setEnabled(true);
        targets.push(node);
        return node;
    }

    function createLayers () {
        const parent = new Node();
        const bottom = createTarget();
        const top = createTarget();
        for (const node of [bottom, top]) {
            parent.addChild(node);
            jest.spyOn(node, 'activeInHierarchy', 'get').mockReturnValue(true);
        }
        top.on(NodeEventType.TOUCH_START, (event: EventTouch) => { event.preventSwallow = true; });
        return { parent, top, bottom };
    }

    function dispatchTouch (type: InputEventType, id = 1): boolean {
        return pointerEventDispatcher.dispatchEvent(createTouchEvent(new Touch(10, 20, id), type));
    }

    function moveMouse (): void {
        const event = new EventMouse(InputEventType.MOUSE_MOVE, false);
        event.setLocation(10, 20);
        pointerEventDispatcher.dispatchEvent(event);
    }

    beforeEach(() => {
        jest.spyOn(UITransform.prototype, 'cameraPriority', 'get').mockReturnValue(0);
    });

    afterEach(() => {
        for (const target of targets) target.eventProcessor.destroy();
        targets.length = 0;
        jest.restoreAllMocks();
    });

    test('hiding an unrelated node only checks active pointer targets', () => {
        const unrelated = new Node();
        const held = createTarget();
        const hovered = createTarget();
        held.on(NodeEventType.TOUCH_START, jest.fn());
        hovered.on(NodeEventType.MOUSE_ENTER, jest.fn());
        const reads = jest.spyOn(Node.prototype, 'visibleInHierarchy', 'get');
        for (let i = 0; i < 32; ++i) {
            createTarget(false).on(NodeEventType.TOUCH_MOVE, jest.fn());
        }
        reads.mockClear();
        unrelated.visible = false;
        expect(reads).not.toHaveBeenCalled();

        dispatchTouch(InputEventType.TOUCH_START);
        moveMouse();
        unrelated.visible = true;
        reads.mockClear();
        unrelated.visible = false;
        expect(reads).toHaveBeenCalledTimes(2);

        dispatchTouch(InputEventType.TOUCH_END);
        dispatchWindowMouse(InputEventType.MOUSE_LEAVE);
        dispatchWindowMouse(InputEventType.MOUSE_ENTER);
        reads.mockClear();
        unrelated.visible = true;
        unrelated.visible = false;
        expect(reads).not.toHaveBeenCalled();
    });

    test('off keeps the gesture available to a later MOVE listener while mouse listeners remain', () => {
        const node = createTarget();
        const start = jest.fn();
        const move = jest.fn();
        node.on(NodeEventType.MOUSE_ENTER, jest.fn());
        node.on(NodeEventType.TOUCH_START, start);
        dispatchTouch(InputEventType.TOUCH_START);
        node.off(NodeEventType.TOUCH_START, start);
        expect(dispatchTouch(InputEventType.TOUCH_MOVE)).toBe(true);
        node.on(NodeEventType.TOUCH_MOVE, move);
        expect(dispatchTouch(InputEventType.TOUCH_MOVE)).toBe(false);
        expect(move).toHaveBeenCalledTimes(1);
    });

    test('replacing once listeners during a gesture keeps the touch and swallows its end', () => {
        const node = createTarget();
        const end = jest.fn();
        node.once(NodeEventType.TOUCH_START, () => {
            node.once(NodeEventType.TOUCH_MOVE, () => node.once(NodeEventType.TOUCH_END, end));
        });
        dispatchTouch(InputEventType.TOUCH_START);
        dispatchTouch(InputEventType.TOUCH_MOVE);
        expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(false);
        expect(end).toHaveBeenCalledTimes(1);
    });

    test('replacing the last once listener on end retains the other finger', () => {
        const node = createTarget();
        const ended: number[] = [];
        function onEnd (event: EventTouch): void {
            ended.push(event.touch!.getID());
            node.once(NodeEventType.TOUCH_END, onEnd);
        }
        node.once(NodeEventType.TOUCH_END, onEnd);
        dispatchTouch(InputEventType.TOUCH_START, 1);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        dispatchTouch(InputEventType.TOUCH_END, 1);
        dispatchTouch(InputEventType.TOUCH_END, 2);
        expect(ended).toEqual([1, 2]);
    });

    describe('touch lifetime in an active scene', () => {
        let scene: Scene;
        let group: Node;
        let child: Node;

        beforeEach(() => {
            scene = new Scene('pointer tests');
            director.runSceneImmediate(scene);
            group = new Node();
            child = new Node();
            scene.addChild(group);
            group.addChild(child);
            jest.spyOn(child.addComponent(UITransform), 'hitTest').mockReturnValue(true);
        });

        afterEach(() => {
            director.runSceneImmediate(new Scene('empty'));
        });

        test('binding END after a once START returns still swallows END without a later cancel', () => {
            const end = jest.fn();
            const cancel = jest.fn();
            group.on(NodeEventType.TOUCH_CANCEL, cancel, undefined, true);
            child.once(NodeEventType.TOUCH_START, jest.fn());
            dispatchTouch(InputEventType.TOUCH_START);
            child.on(NodeEventType.TOUCH_END, end);
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(false);
            expect(end).toHaveBeenCalledTimes(1);
            child.destroy();
            CCObject._deferredDestroy();
            expect(cancel).not.toHaveBeenCalled();
        });

        test.each([InputEventType.TOUCH_END, InputEventType.TOUCH_CANCEL])(
            'after targetOff during MOVE, %s releases only the finished finger before hiding',
            (terminal) => {
                const owner = {};
                const canceled: number[] = [];
                group.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => canceled.push(event.touch!.getID()), undefined, true);
                child.on(NodeEventType.TOUCH_MOVE, () => child.targetOff(owner), owner);
                dispatchTouch(InputEventType.TOUCH_START, 1);
                dispatchTouch(InputEventType.TOUCH_START, 2);
                dispatchTouch(InputEventType.TOUCH_MOVE, 1);
                expect(dispatchTouch(terminal, 1)).toBe(true);
                expect(canceled).toEqual([]);
                child.visible = false;
                expect(canceled).toEqual([2]);
                child.destroy();
                CCObject._deferredDestroy();
                expect(canceled).toEqual([2]);
            },
        );

        test.each(['disabled', 'inactive', 'off'])('destroy after %s still cancels the parent capture', (mode) => {
            const cancel = jest.fn();
            group.on(NodeEventType.TOUCH_CANCEL, cancel, undefined, true);
            const button = child.addComponent(Button);
            dispatchTouch(InputEventType.TOUCH_START);
            if (mode === 'disabled') button.enabled = false;
            if (mode === 'inactive') child.active = false;
            if (mode === 'off') child.targetOff(button);
            child.destroy();
            expect(cancel).not.toHaveBeenCalled();
            CCObject._deferredDestroy();
            expect(cancel).toHaveBeenCalledTimes(1);
        });

        test('reusing the target during cancel drops the remaining finger and leave', () => {
            const pool = new NodePool();
            const log: string[] = [];
            child.on(NodeEventType.MOUSE_ENTER, jest.fn());
            child.once(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => {
                log.push('cancel' + event.getID());
                pool.put(child);
                const reused = pool.get()!;
                reused.on(NodeEventType.TOUCH_CANCEL, () => log.push('stale cancel'));
                reused.on(NodeEventType.MOUSE_LEAVE, () => log.push('stale leave'));
                reused.visible = true;
                scene.addChild(reused);
            });
            moveMouse();
            dispatchTouch(InputEventType.TOUCH_START, 1);
            dispatchTouch(InputEventType.TOUCH_START, 2);
            child.visible = false;
            expect(log).toEqual(['cancel1']);
        });

        test('hiding a recycled node before the next mouse move does not send a stale leave', () => {
            const pool = new NodePool();
            const leave = jest.fn();
            child.on(NodeEventType.MOUSE_ENTER, jest.fn());
            moveMouse();
            pool.put(child);
            group.addChild(pool.get()!);
            child.on(NodeEventType.MOUSE_LEAVE, leave);
            child.visible = false;
            expect(leave).not.toHaveBeenCalled();
        });

        test('only deactivating the hovered subtree resets mouse enter', () => {
            const enter = jest.fn();
            child.on(NodeEventType.MOUSE_ENTER, enter);
            const sibling = new Node();
            group.addChild(sibling);
            moveMouse();
            sibling.active = false;
            moveMouse();
            expect(enter).toHaveBeenCalledTimes(1);

            group.active = false;
            group.active = true;
            moveMouse();
            expect(enter).toHaveBeenCalledTimes(2);
        });

        test('moving a hovered node under a hidden inactive parent still sends leave once', () => {
            const destination = new Node();
            destination.active = false;
            destination.visible = false;
            scene.addChild(destination);
            const leave = jest.fn();
            child.on(NodeEventType.MOUSE_LEAVE, leave);
            moveMouse();
            destination.addChild(child);
            expect(leave).toHaveBeenCalledTimes(1);
        });

        test('hiding in capture completes MOVE before CANCEL', () => {
            const log: string[] = [];
            group.on(NodeEventType.TOUCH_MOVE, () => { child.visible = false; }, undefined, true);
            child.on(NodeEventType.TOUCH_MOVE, () => log.push('move'));
            child.on(NodeEventType.TOUCH_CANCEL, () => log.push('cancel'));
            dispatchTouch(InputEventType.TOUCH_START);
            dispatchTouch(InputEventType.TOUCH_MOVE);
            expect(log).toEqual(['move', 'cancel']);
        });

        test('hiding inside ENTER finishes all listeners before LEAVE resets the button', () => {
            const log: string[] = [];
            child.on(NodeEventType.MOUSE_ENTER, () => { child.visible = false; });
            const button = child.addComponent(Button);
            child.on(NodeEventType.MOUSE_ENTER, () => log.push('enter'));
            child.on(NodeEventType.MOUSE_LEAVE, () => log.push('leave'));
            moveMouse();
            expect(log).toEqual(['enter', 'leave']);
            expect(button['_hovered']).toBe(false);
        });

        test.each([
            'button', 'subtree', 'hidden button', 'button before ancestor deactivation',
            'button before end', 'subtree before cancel',
        ])('destroying a pressed %s cancels each finger once', (mode) => {
            const parent = new Node();
            scene.addChild(parent);
            parent.addChild(group);
            jest.spyOn(parent.addComponent(UITransform), 'hitTest').mockReturnValue(false);
            child.addComponent(Button);
            const canceled: number[] = [];
            parent.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => {
                canceled.push(event.touch!.getID());
            }, undefined, true);
            dispatchTouch(InputEventType.TOUCH_START, 1);
            dispatchTouch(InputEventType.TOUCH_START, 2);
            if (mode === 'hidden button') child.visible = false;
            (mode.startsWith('subtree') ? group : child).destroy();
            if (mode === 'button before ancestor deactivation') group.active = false;
            if (mode === 'button before end') dispatchTouch(InputEventType.TOUCH_END, 1);
            if (mode === 'subtree before cancel') dispatchTouch(InputEventType.TOUCH_CANCEL, 1);
            if (mode !== 'hidden button') expect(canceled).toEqual([]);
            CCObject._deferredDestroy();
            expect(canceled).toEqual([1, 2]);
        });

        test.each([InputEventType.TOUCH_END, InputEventType.TOUCH_CANCEL, null])(
            'a button pooled during parent destruction cannot inherit a touch (terminal before reuse: %s)',
            (terminal) => {
                child.addComponent(Button);
                const pool = new NodePool();
                dispatchTouch(InputEventType.TOUCH_START);
                group.destroy();
                pool.put(child);
                CCObject._deferredDestroy();

                if (terminal) {
                    expect(dispatchTouch(terminal)).toBe(true);
                    const reads = jest.spyOn(child, 'visibleInHierarchy', 'get');
                    const unrelated = new Node();
                    unrelated.visible = false;
                    expect(reads).not.toHaveBeenCalled();
                }

                scene.addChild(pool.get()!);
                const cancel = jest.fn();
                child.on(NodeEventType.TOUCH_CANCEL, cancel);
                expect(dispatchTouch(InputEventType.TOUCH_MOVE)).toBe(true);
                child.visible = false;
                expect(cancel).not.toHaveBeenCalled();

                child.visible = true;
                dispatchTouch(InputEventType.TOUCH_START);
                child.visible = false;
                expect(cancel).toHaveBeenCalledTimes(1);
            },
        );

        test.each([NodeEventType.TOUCH_START, NodeEventType.TOUCH_MOVE])(
            'detaching and reattaching inside %s ends the old gesture without removing listeners',
            (type) => {
                const cancel = jest.fn();
                child.on(NodeEventType.TOUCH_CANCEL, cancel);
                child.once(type, () => {
                    group.removeFromParent();
                    scene.addChild(group);
                });
                dispatchTouch(InputEventType.TOUCH_START);
                if (type === NodeEventType.TOUCH_MOVE) dispatchTouch(InputEventType.TOUCH_MOVE);
                expect(dispatchTouch(InputEventType.TOUCH_MOVE)).toBe(true);
                group.visible = false;
                expect(cancel).not.toHaveBeenCalled();
            },
        );

        test('reactivation during nested starts invalidates both pending touches', () => {
            const starts: number[] = [];
            child.on(NodeEventType.TOUCH_START, (event: EventTouch) => {
                const id = event.touch!.getID();
                starts.push(id);
                if (id === 1) {
                    dispatchTouch(InputEventType.TOUCH_START, 2);
                } else {
                    group.active = false;
                    group.active = true;
                }
            });
            dispatchTouch(InputEventType.TOUCH_START, 1);
            expect(starts).toEqual([1, 2]);
            expect(dispatchTouch(InputEventType.TOUCH_END, 1)).toBe(true);
            expect(dispatchTouch(InputEventType.TOUCH_END, 2)).toBe(true);
        });

        test.each(['disable', 'inactive parent', 'pool'])('deactivation releases touches before reuse via %s', (mode) => {
            const cancel = jest.fn();
            child.on(NodeEventType.TOUCH_CANCEL, cancel);
            dispatchTouch(InputEventType.TOUCH_START);
            const pool = new NodePool();
            if (mode === 'pool') {
                pool.put(group);
            } else if (mode === 'disable') {
                group.active = false;
            } else {
                const inactive = new Node();
                inactive.active = false;
                scene.addChild(inactive);
                inactive.addChild(group);
            }
            group.visible = false;
            expect(cancel).not.toHaveBeenCalled();
            group.visible = true;
            if (mode === 'disable') group.active = true;
            else scene.addChild(mode === 'pool' ? pool.get()! : group);
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(true);
            expect(dispatchTouch(InputEventType.TOUCH_START)).toBe(false);
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(false);
        });

        test('moving into a hidden inactive parent still cancels once', () => {
            const destination = new Node();
            destination.active = false;
            destination.visible = false;
            scene.addChild(destination);
            const cancel = jest.fn();
            child.on(NodeEventType.TOUCH_CANCEL, cancel);
            dispatchTouch(InputEventType.TOUCH_START);
            destination.addChild(group);
            expect(cancel).toHaveBeenCalledTimes(1);
            dispatchTouch(InputEventType.TOUCH_CANCEL);
            expect(cancel).toHaveBeenCalledTimes(1);
        });

        test('moving a pressed button into a hidden inactive parent cancels after onDisable removes its listeners', () => {
            const destination = new Node();
            destination.active = false;
            destination.visible = false;
            group.addChild(destination);
            child.addComponent(Button);
            const cancel = jest.fn();
            group.on(NodeEventType.TOUCH_CANCEL, cancel, undefined, true);

            dispatchTouch(InputEventType.TOUCH_START);
            destination.addChild(child);
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(cancel.mock.calls[0][0].target).toBe(child);
            dispatchTouch(InputEventType.TOUCH_CANCEL);
            expect(cancel).toHaveBeenCalledTimes(1);
        });

        test('reactivating a child rescued from a destroying parent drops its old touch', () => {
            const end = jest.fn();
            child.on(NodeEventType.TOUCH_END, end);
            dispatchTouch(InputEventType.TOUCH_START);
            group.destroy();
            scene.addChild(child);
            CCObject._deferredDestroy();
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(true);
            expect(end).not.toHaveBeenCalled();
        });

        test('deactivation inside start still cancels after start if the node stays inactive', () => {
            const events: string[] = [];
            child.on(NodeEventType.TOUCH_START, () => {
                group.active = false;
                events.push('start');
            });
            child.on(NodeEventType.TOUCH_CANCEL, () => events.push('cancel'));
            dispatchTouch(InputEventType.TOUCH_START);
            expect(events).toEqual(['start', 'cancel']);
        });

        test.each(['active reparent', 'pause and resume', 'unrelated activation'])('%s preserves an active gesture', (mode) => {
            const end = jest.fn();
            child.on(NodeEventType.TOUCH_END, end);
            dispatchTouch(InputEventType.TOUCH_START);
            if (mode === 'active reparent') {
                scene.addChild(child);
            } else if (mode === 'pause and resume') {
                group.pauseSystemEvents(true);
                group.resumeSystemEvents(true);
            } else {
                const sibling = new Node();
                scene.addChild(sibling);
                sibling.active = false;
            }
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(false);
            expect(end).toHaveBeenCalledTimes(1);
        });
    });

    describe('pointer dispatch order', () => {
        test('hiding during nested input waits for the outer event and lower layers', () => {
            const { top, bottom } = createLayers();
            const log: string[] = [];
            top.on(NodeEventType.MOUSE_ENTER, () => {
                top.visible = false;
                log.push('enter');
            });
            top.on(NodeEventType.TOUCH_START, () => {
                moveMouse();
                log.push('start');
            });
            bottom.on(NodeEventType.TOUCH_START, () => log.push('bottom'));
            top.on(NodeEventType.TOUCH_CANCEL, () => log.push('cancel'));
            top.on(NodeEventType.MOUSE_LEAVE, () => log.push('leave'));
            dispatchTouch(InputEventType.TOUCH_START);
            expect(log).toEqual(['enter', 'start', 'bottom', 'cancel', 'leave']);
        });

        test('hiding in START then showing immediately cannot resume that gesture', () => {
            const node = createTarget();
            const log: string[] = [];
            node.on(NodeEventType.TOUCH_START, () => {
                node.visible = false;
                node.visible = true;
                log.push('start');
            });
            node.on(NodeEventType.TOUCH_CANCEL, () => log.push('cancel'));
            node.on(NodeEventType.TOUCH_END, () => log.push('end'));
            dispatchTouch(InputEventType.TOUCH_START);
            expect(dispatchTouch(InputEventType.TOUCH_END)).toBe(true);
            expect(log).toEqual(['start', 'cancel']);
        });

        test('hiding again during cancel appends events instead of recursing', () => {
            const { top, bottom } = createLayers();
            const log: string[] = [];
            top.on(NodeEventType.TOUCH_CANCEL, () => {
                bottom.visible = false;
                log.push('top');
            });
            bottom.on(NodeEventType.TOUCH_CANCEL, () => log.push('bottom'));
            dispatchTouch(InputEventType.TOUCH_START);
            top.visible = false;
            expect(log).toEqual(['top', 'bottom']);
        });

        test('removing listeners during MOVE takes effect before the deferred cancel', () => {
            const node = createTarget();
            const removed = jest.fn();
            const cancel = jest.fn();
            node.on(NodeEventType.TOUCH_MOVE, () => {
                node.visible = false;
                node.off(NodeEventType.TOUCH_MOVE, removed);
                node.off(NodeEventType.TOUCH_CANCEL, removed);
            });
            node.on(NodeEventType.TOUCH_MOVE, removed);
            node.on(NodeEventType.TOUCH_CANCEL, removed);
            node.on(NodeEventType.TOUCH_CANCEL, cancel);
            dispatchTouch(InputEventType.TOUCH_START);
            dispatchTouch(InputEventType.TOUCH_MOVE);
            expect(removed).not.toHaveBeenCalled();
            expect(cancel).toHaveBeenCalledTimes(1);
        });

        test('a parent without UITransform can capture a touch', () => {
            const parent = new Node();
            targets.push(parent);
            const child = createTarget();
            parent.addChild(child);
            const order: string[] = [];
            parent.on(NodeEventType.TOUCH_START, () => order.push('capture'), undefined, true);
            child.on(NodeEventType.TOUCH_START, () => order.push('child'));
            dispatchTouch(InputEventType.TOUCH_START);
            expect(order).toEqual(['capture', 'child']);
        });

        test('nested input defers sibling reordering until the next independent event', () => {
            const { top, bottom } = createLayers();
            const order: string[] = [];
            top.on(NodeEventType.TOUCH_START, () => {
                order.push('top');
                bottom.setSiblingIndex(1);
                moveMouse();
            });
            bottom.on(NodeEventType.TOUCH_START, () => order.push('bottom'));
            dispatchTouch(InputEventType.TOUCH_START, 1);
            expect(order).toEqual(['top', 'bottom']);
            dispatchTouch(InputEventType.TOUCH_START, 2);
            expect(order).toEqual(['top', 'bottom', 'bottom']);
        });

        test.each([
            { type: InputEventType.TOUCH_END, pass: false },
            { type: InputEventType.TOUCH_END, pass: true },
            { type: InputEventType.TOUCH_CANCEL, pass: false },
            { type: InputEventType.TOUCH_CANCEL, pass: true },
        ])(
            'a new gesture with the same ID survives $type on both layers (preventSwallow = $pass)',
            ({ type, pass }) => {
                const { top, bottom } = createLayers();
                const events: string[] = [];
                top.on(type, (event: EventTouch) => {
                    events.push('top finish');
                    dispatchTouch(InputEventType.TOUCH_START);
                    event.preventSwallow = pass;
                });
                bottom.on(type, () => events.push('bottom finish'));
                top.on(NodeEventType.TOUCH_MOVE, (event: EventTouch) => {
                    events.push('top move');
                    event.preventSwallow = true;
                });
                bottom.on(NodeEventType.TOUCH_MOVE, () => events.push('bottom move'));
                dispatchTouch(InputEventType.TOUCH_START);
                dispatchTouch(type);
                dispatchTouch(InputEventType.TOUCH_MOVE);
                expect(events).toEqual(['top finish', 'top move', 'bottom move']);
            },
        );

        test.each([InputEventType.TOUCH_END, InputEventType.TOUCH_CANCEL])(
            'a nested terminal event cannot finish the lower layer during %s',
            (type) => {
                const { top, bottom } = createLayers();
                const events: string[] = [];
                top.on(type, (event: EventTouch) => {
                    events.push('top');
                    dispatchTouch(type);
                    events.push('top done');
                    event.preventSwallow = true;
                });
                bottom.on(type, () => events.push('bottom'));
                dispatchTouch(InputEventType.TOUCH_START);
                dispatchTouch(type);
                expect(events).toEqual(['top', 'top done', 'bottom']);
            },
        );

        test.each([InputEventType.TOUCH_END, InputEventType.TOUCH_CANCEL])(
            'hiding and restarting only the lower layer during %s preserves the new gesture',
            (type) => {
                const { top, bottom } = createLayers();
                const events: string[] = [];
                top.on(type, (event: EventTouch) => {
                    bottom.visible = false;
                    bottom.visible = true;
                    top.pauseSystemEvents(false);
                    dispatchTouch(InputEventType.TOUCH_START);
                    event.preventSwallow = true;
                    events.push('top done');
                });
                bottom.on(NodeEventType.TOUCH_END, () => events.push('end'));
                bottom.on(NodeEventType.TOUCH_CANCEL, () => events.push('cancel'));
                bottom.on(NodeEventType.TOUCH_MOVE, () => events.push('move'));
                dispatchTouch(InputEventType.TOUCH_START);
                dispatchTouch(type);
                dispatchTouch(InputEventType.TOUCH_MOVE);
                expect(events).toEqual(['top done', 'cancel', 'move']);
            },
        );

        test('hiding both layers during end still cancels the lower target', () => {
            const { parent, top, bottom } = createLayers();
            const events: string[] = [];
            top.on(NodeEventType.TOUCH_END, () => {
                events.push('top end');
                parent.visible = false;
            });
            bottom.on(NodeEventType.TOUCH_CANCEL, () => events.push('bottom cancel'));
            dispatchTouch(InputEventType.TOUCH_START);
            dispatchTouch(InputEventType.TOUCH_END);
            expect(events).toEqual(['top end', 'bottom cancel']);
        });
    });

    test('pausing in a second start cancels only the new finger', () => {
        const node = createTarget();
        const events: string[] = [];
        node.on(NodeEventType.TOUCH_START, (event: EventTouch) => {
            if (event.getID() === 2) node.pauseSystemEvents(false);
        });
        node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push('cancel' + event.getID()));
        node.on(NodeEventType.TOUCH_END, (event: EventTouch) => events.push('end' + event.getID()));
        dispatchTouch(InputEventType.TOUCH_START, 1);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        node.resumeSystemEvents(false);
        dispatchTouch(InputEventType.TOUCH_END, 1);
        expect(events).toEqual(['cancel2', 'end1']);
    });

    test('ending outside one target does not cancel the next target underneath', () => {
        const { top, bottom } = createLayers();
        const events: string[] = [];
        top.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => {
            events.push('top cancel');
            event.preventSwallow = true;
        });
        bottom.on(NodeEventType.TOUCH_END, () => events.push('bottom end'));
        dispatchTouch(InputEventType.TOUCH_START);
        jest.spyOn(top.getComponent(UITransform)!, 'hitTest').mockReturnValue(false);
        dispatchTouch(InputEventType.TOUCH_END);
        expect(events).toEqual(['top cancel', 'bottom end']);
    });

    test('ending outside with one finger does not cancel another in the same input batch', () => {
        const node = createTarget();
        const events: string[] = [];
        node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push('cancel' + event.getID()));
        node.on(NodeEventType.TOUCH_END, (event: EventTouch) => events.push('end' + event.getID()));
        const touches = [new Touch(10, 20, 1), new Touch(20, 30, 2)];
        input['_dispatchEventTouch'](new EventTouch(touches, false, InputEventType.TOUCH_START, touches));
        jest.spyOn(node.getComponent(UITransform)!, 'hitTest').mockReturnValueOnce(false);
        input['_dispatchEventTouch'](new EventTouch(touches, false, InputEventType.TOUCH_END));
        expect(events).toEqual(['cancel1', 'end2']);
    });

    test('hiding cancels targets in first claim order and fingers in order within each target', () => {
        const { parent, top, bottom } = createLayers();
        const events: string[] = [];
        top.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push('top' + event.getID()));
        bottom.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push('bottom' + event.getID()));
        jest.spyOn(top.getComponent(UITransform)!, 'hitTest').mockReturnValueOnce(false);
        dispatchTouch(InputEventType.TOUCH_START, 1);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        parent.visible = false;
        expect(events).toEqual(['bottom1', 'bottom2', 'top2']);
    });

    test('hiding the top layer during MOVE lets the lower layer finish the gesture', () => {
        const { top, bottom } = createLayers();
        const events: string[] = [];
        top.on(NodeEventType.TOUCH_MOVE, (event: EventTouch) => {
            top.visible = false;
            event.preventSwallow = true;
        });
        top.on(NodeEventType.TOUCH_CANCEL, () => events.push('top cancel'));
        bottom.on(NodeEventType.TOUCH_MOVE, () => events.push('bottom move'));
        bottom.on(NodeEventType.TOUCH_END, () => events.push('bottom end'));

        dispatchTouch(InputEventType.TOUCH_START);
        dispatchTouch(InputEventType.TOUCH_MOVE);
        dispatchTouch(InputEventType.TOUCH_END);
        expect(events).toEqual(['bottom move', 'top cancel', 'bottom end']);
    });

    test('hiding also cancels targets that unregistered while awaiting destruction', () => {
        const parent = createTarget(false);
        const live = createTarget();
        const removed = new Node();
        jest.spyOn(removed.addComponent(UITransform), 'hitTest').mockReturnValue(true);
        removed.eventProcessor.setEnabled(true);
        const claimed: Node[] = [];
        const canceled: Node[] = [];
        for (const child of [live, removed]) {
            parent.addChild(child);
            child.on(NodeEventType.TOUCH_START, (event: EventTouch) => {
                claimed.push(child);
                event.preventSwallow = true;
            });
        }
        parent.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => canceled.push(event.target as Node), undefined, true);
        dispatchTouch(InputEventType.TOUCH_START);
        removed.destroy();
        removed.off(NodeEventType.TOUCH_START);
        parent.visible = false;
        CCObject._deferredDestroy();
        expect(claimed).toHaveLength(2);
        expect(canceled).toEqual(claimed);
    });

    test('sibling changes reorder input cancels but not cancels caused by hiding', () => {
        const { parent, top, bottom } = createLayers();
        const events: string[] = [];
        top.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push('top' + event.getID()));
        bottom.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => {
            events.push('bottom' + event.getID());
            event.preventSwallow = true;
        });
        dispatchTouch(InputEventType.TOUCH_START, 1);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        bottom.setSiblingIndex(1);
        dispatchTouch(InputEventType.TOUCH_CANCEL, 1);
        expect(events).toEqual(['bottom1', 'top1']);
        parent.visible = false;
        expect(events).toEqual(['bottom1', 'top1', 'top2', 'bottom2']);
    });

    test.each([InputEventType.TOUCH_END, InputEventType.TOUCH_CANCEL])('swallowing %s releases just that finger on all layers', (type) => {
        const { parent, top, bottom } = createLayers();
        const events: string[] = [];
        for (const node of [top, bottom]) {
            const layer = node === top ? 'top' : 'bottom';
            node.on(NodeEventType.TOUCH_END, (event: EventTouch) => events.push(layer + event.getID()));
            node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => events.push(layer + event.getID()));
        }
        dispatchTouch(InputEventType.TOUCH_START, 1);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        expect(dispatchTouch(type, 1)).toBe(false);
        parent.visible = false;
        expect(events).toEqual(['top1', 'top2', 'bottom2']);
    });

    test('a paused target releases a finished touch without a later cancel', () => {
        const node = createTarget();
        const cancel = jest.fn();
        node.on(NodeEventType.TOUCH_CANCEL, cancel);
        dispatchTouch(InputEventType.TOUCH_START);
        node.pauseSystemEvents(false);
        dispatchTouch(InputEventType.TOUCH_END);
        node.resumeSystemEvents(false);
        node.visible = false;
        expect(cancel).not.toHaveBeenCalled();
    });

    test('a node hidden through visible does not receive touch or mouse events', () => {
        const node = createTarget();

        const touchStarts: EventTouch[] = [];
        const mouseDowns: EventMouse[] = [];
        node.on(NodeEventType.TOUCH_START, (event: EventTouch) => touchStarts.push(event));
        node.on(NodeEventType.MOUSE_DOWN, (event: EventMouse) => mouseDowns.push(event));

        node.visible = false;

        const touch = new Touch(10, 10, 1);
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START));
        const mouseDown = new EventMouse(InputEventType.MOUSE_DOWN, false);
        mouseDown.setLocation(10, 10);
        pointerEventDispatcher.dispatchEvent(mouseDown);
        expect(touchStarts.length).toBe(0);
        expect(mouseDowns.length).toBe(0);

        node.visible = true;
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START));
        pointerEventDispatcher.dispatchEvent(mouseDown);
        expect(touchStarts.length).toBe(1);
        expect(mouseDowns.length).toBe(1);
    });

    test('hiding a node while holding a touch dispatches touch cancel and releases the claim', () => {
        const node = createTarget();

        const touchStarts: EventTouch[] = [];
        const touchMoves: EventTouch[] = [];
        const touchCancels: EventTouch[] = [];
        node.on(NodeEventType.TOUCH_START, (event: EventTouch) => touchStarts.push(event));
        node.on(NodeEventType.TOUCH_MOVE, (event: EventTouch) => touchMoves.push(event));
        node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => touchCancels.push(event));

        const touch = new Touch(10, 10, 1);
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START));
        expect(touchStarts.length).toBe(1);

        node.visible = false;
        expect(touchCancels.length).toBe(1);
        expect(touchCancels[0].touch).toBe(touch);

        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_MOVE));
        expect(touchMoves.length).toBe(0);
    });

    test('visibility changes keep the pauseSystemEvents state of children', () => {
        const parent = new Node('parent');
        const child = new Node('child');
        parent.addChild(child);

        child.eventProcessor.setEnabled(true);
        child.pauseSystemEvents(false);
        expect(child.eventProcessor.isEnabled).toBe(false);
        parent.visible = false;
        parent.visible = true;
        expect(child.eventProcessor.isEnabled).toBe(false);

        child.resumeSystemEvents(false);
        expect(child.eventProcessor.isEnabled).toBe(true);
        parent.visible = false;
        parent.visible = true;
        expect(child.eventProcessor.isEnabled).toBe(true);
    });

    test('hiding a node inside its touch start callback cancels the claim after start', () => {
        const node = createTarget();

        const events: string[] = [];
        node.on(NodeEventType.TOUCH_START, () => {
            events.push('start');
            node.visible = false;
        });
        node.on(NodeEventType.TOUCH_MOVE, () => events.push('move'));
        node.on(NodeEventType.TOUCH_CANCEL, () => events.push('cancel'));

        const touch = new Touch(10, 10, 2);
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START));
        expect(events).toEqual(['start', 'cancel']);

        node.visible = true;
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_MOVE));
        expect(events).toEqual(['start', 'cancel']);
    });

    test('touch cancel is dispatched after touch start when a parent capture hides the target', () => {
        const parent = new Node('parent');
        parent.addComponent(UITransform);
        const child = createTarget();
        parent.addChild(child);

        const events: string[] = [];
        const cancels: EventTouch[] = [];
        parent.on(NodeEventType.TOUCH_START, () => {
            parent.visible = false;
        }, undefined, true);
        targets.push(parent);
        child.on(NodeEventType.TOUCH_START, () => events.push('start'));
        child.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => {
            events.push('cancel');
            cancels.push(event);
        });

        const touch = new Touch(10, 20, 3);
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START, 7));
        expect(events).toEqual(['start', 'cancel']);
        expect(cancels[0].windowId).toBe(7);
    });

    test('hiding in the first touch start listener does not cancel before other start listeners', () => {
        const node = createTarget();

        const events: string[] = [];
        node.on(NodeEventType.TOUCH_START, () => {
            events.push('start1');
            node.visible = false;
        });
        node.on(NodeEventType.TOUCH_START, () => events.push('start2'));
        node.on(NodeEventType.TOUCH_CANCEL, () => events.push('cancel'));

        dispatchTouch(InputEventType.TOUCH_START, 4);
        expect(events).toEqual(['start1', 'start2', 'cancel']);
    });

    test('hiding in touch end releases only that finger before callbacks', () => {
        const node = createTarget();
        const canceled: number[] = [];
        node.on(NodeEventType.TOUCH_END, () => { node.visible = false; });
        node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => canceled.push(event.touch!.getID()));
        dispatchTouch(InputEventType.TOUCH_START);
        dispatchTouch(InputEventType.TOUCH_START, 2);
        dispatchTouch(InputEventType.TOUCH_END);
        expect(canceled).toEqual([2]);
    });

    test('cancel can detach a child after its siblings have been hidden', () => {
        const parent = new Node();
        const first = createTarget();
        const second = new Node();
        parent.addChild(first);
        parent.addChild(second);
        first.on(NodeEventType.TOUCH_CANCEL, () => {
            expect(second.visibleInHierarchy).toBe(false);
            first.removeFromParent();
        });
        dispatchTouch(InputEventType.TOUCH_START);
        parent.visible = false;
        expect(first.parent).toBeNull();
        expect(second.visibleInHierarchy).toBe(false);
    });

    test('canceling multiple targets is not affected by callbacks showing the parent again', () => {
        const parent = new Node();
        const first = createTarget();
        const second = createTarget();
        parent.addChild(first);
        parent.addChild(second);

        const canceled: string[] = [];
        first.on(NodeEventType.TOUCH_START, (event: EventTouch) => { event.preventSwallow = true; });
        second.on(NodeEventType.TOUCH_START, (event: EventTouch) => { event.preventSwallow = true; });
        first.on(NodeEventType.TOUCH_CANCEL, () => {
            canceled.push('first');
            parent.visible = true;
        });
        second.on(NodeEventType.TOUCH_CANCEL, () => {
            canceled.push('second');
            parent.visible = true;
        });

        dispatchTouch(InputEventType.TOUCH_START, 6);
        parent.visible = false;
        expect(canceled.length).toBe(2);
        expect(canceled).toContain('first');
        expect(canceled).toContain('second');
    });

    test('reparenting into a hidden subtree cancels active pointers once', () => {
        const node = createTarget();
        const parent = new Node();
        parent.visible = false;
        const events: string[] = [];
        const cancel = jest.fn();
        node.on(NodeEventType.MOUSE_ENTER, () => events.push('enter'));
        node.on(NodeEventType.MOUSE_LEAVE, () => events.push('leave'));
        node.on(NodeEventType.TOUCH_CANCEL, cancel);
        moveMouse();
        dispatchTouch(InputEventType.TOUCH_START);
        parent.addChild(node);
        parent.visible = true;
        dispatchTouch(InputEventType.TOUCH_CANCEL);
        expect(events).toEqual(['enter', 'leave']);
        expect(cancel).toHaveBeenCalledTimes(1);
        moveMouse();
        expect(events).toEqual(['enter', 'leave', 'enter']);
    });

    test('hiding a parent inside PARENT_CHANGED cancels active pointers', () => {
        const node = createTarget();
        const parent = new Node();
        const leave = jest.fn();
        const cancel = jest.fn();
        node.on(NodeEventType.MOUSE_LEAVE, leave);
        node.on(NodeEventType.TOUCH_CANCEL, cancel);
        node.on(NodeEventType.PARENT_CHANGED, () => { parent.visible = false; });
        moveMouse();
        dispatchTouch(InputEventType.TOUCH_START);
        parent.addChild(node);
        expect(parent.visibleInHierarchy).toBe(false);
        expect(node.visibleInHierarchy).toBe(false);
        expect(leave).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    test('synthetic touch cancel keeps windowId and all touching points', () => {
        const node = createTarget();
        const cancels: EventTouch[] = [];
        node.on(NodeEventType.TOUCH_CANCEL, (event: EventTouch) => cancels.push(event));

        const touch = new Touch(10, 20, 8);
        const other = new Touch(11, 21, 9);
        const active = jest.spyOn(input, 'getAllTouches').mockReturnValue([touch]);
        pointerEventDispatcher.dispatchEvent(createTouchEvent(touch, InputEventType.TOUCH_START, 7, [touch]));
        active.mockReturnValue([touch, other]);
        node.visible = false;

        expect(cancels.length).toBe(1);
        expect(cancels[0].touch).toBe(touch);
        expect(cancels[0].windowId).toBe(7);
        expect(cancels[0].getAllTouches().map((t) => t.getID())).toEqual([8, 9]);

        node.visible = true;
        pointerEventDispatcher.dispatchEvent(createTouchEvent(other, InputEventType.TOUCH_START, 7, [touch, other]));
        active.mockReturnValue([other]);
        node.visible = false;
        expect(cancels[1].getAllTouches().map((t) => t.getID())).toEqual([9]);
    });

    test('hiding a hovered node sends a leave with default coordinates and windowId', () => {
        const node = createTarget();
        const events: EventMouse[] = [];
        node.on(NodeEventType.MOUSE_MOVE, (event: EventMouse) => events.push(event));
        node.on(NodeEventType.MOUSE_LEAVE, (event: EventMouse) => events.push(event));

        const move = new EventMouse(InputEventType.MOUSE_MOVE, false, undefined, 7);
        move.setLocation(10, 20);
        pointerEventDispatcher.dispatchEvent(move);
        node.visible = false;

        expect(events.map((e) => [e.type, e.getLocationX(), e.getLocationY(), e.windowId])).toEqual([
            [NodeEventType.MOUSE_MOVE, 10, 20, 7],
            [NodeEventType.MOUSE_LEAVE, 0, 0, 0],
        ]);
    });

    test('replacing a once enter listener with leave preserves the current hover', () => {
        const node = createTarget();
        const leave = jest.fn();
        node.once(NodeEventType.MOUSE_ENTER, () => node.on(NodeEventType.MOUSE_LEAVE, leave));
        moveMouse();
        node.visible = false;
        expect(leave).toHaveBeenCalledTimes(1);
    });

    test('removing the last mouse listener clears hover even with touch listeners', () => {
        const node = createTarget();
        const leave = jest.fn();
        node.on(NodeEventType.TOUCH_START, jest.fn());
        node.once(NodeEventType.MOUSE_ENTER, jest.fn());
        moveMouse();
        node.on(NodeEventType.MOUSE_LEAVE, leave);
        node.visible = false;
        expect(leave).not.toHaveBeenCalled();
    });

    test('window mouse enter still resets the leave state while the node is hidden', () => {
        const node = createTarget();
        const events: string[] = [];
        node.on(NodeEventType.MOUSE_ENTER, () => events.push('enter'));
        node.on(NodeEventType.MOUSE_LEAVE, () => events.push('leave'));
        node.on(NodeEventType.MOUSE_MOVE, () => events.push('move'));

        moveMouse();
        expect(events).toEqual(['enter', 'move']);

        dispatchWindowMouse(InputEventType.MOUSE_LEAVE);
        expect(events).toEqual(['enter', 'move', 'leave']);

        node.visible = false;
        dispatchWindowMouse(InputEventType.MOUSE_ENTER);
        node.visible = true;
        moveMouse();
        expect(events).toEqual(['enter', 'move', 'leave', 'enter', 'move']);
    });

    test('hiding during mouse enter leaves after dispatch and skips move', () => {
        const node = createTarget();
        const events: string[] = [];
        node.on(NodeEventType.MOUSE_ENTER, () => {
            events.push('enter');
            node.visible = false;
        });
        node.on(NodeEventType.MOUSE_LEAVE, () => events.push('leave'));
        node.on(NodeEventType.MOUSE_MOVE, () => events.push('move'));
        moveMouse();
        expect(events).toEqual(['enter', 'leave']);
    });

    test.each([false, true])('hiding on mouse enter respects preventSwallow = %s', (pass) => {
        const { top, bottom } = createLayers();
        const events: string[] = [];
        top.on(NodeEventType.MOUSE_ENTER, (event: EventMouse) => {
            events.push('top enter');
            event.preventSwallow = pass;
            top.visible = false;
        });
        top.on(NodeEventType.MOUSE_LEAVE, () => events.push('top leave'));
        bottom.on(NodeEventType.MOUSE_ENTER, () => events.push('bottom enter'));
        bottom.on(NodeEventType.MOUSE_MOVE, () => events.push('bottom move'));
        moveMouse();
        expect(events).toEqual(pass ? ['top enter', 'bottom enter', 'bottom move', 'top leave'] : ['top enter', 'top leave']);
    });

    test('a leave callback hiding the next target lets the same move reach the layer below', () => {
        const { top, bottom } = createLayers();
        const move = jest.fn();
        top.on(NodeEventType.MOUSE_ENTER, jest.fn());
        bottom.on(NodeEventType.MOUSE_LEAVE, () => { top.visible = false; });
        bottom.on(NodeEventType.MOUSE_MOVE, move);
        jest.spyOn(top.getComponent(UITransform)!, 'hitTest').mockReturnValueOnce(false);
        moveMouse();
        moveMouse();
        expect(top.visible).toBe(false);
        expect(move).toHaveBeenCalledTimes(2);
    });

    test('previous hover target may hide itself during leave', () => {
        const first = createTarget();
        const second = createTarget();
        const events: string[] = [];
        first.on(NodeEventType.MOUSE_LEAVE, () => {
            events.push('leave');
            first.visible = false;
        });
        second.on(NodeEventType.MOUSE_ENTER, () => events.push('enter'));
        second.eventProcessor.setEnabled(false);
        moveMouse();
        first.pauseSystemEvents(false);
        second.eventProcessor.setEnabled(true);
        moveMouse();
        expect(events).toEqual(['leave', 'enter']);
    });
});
