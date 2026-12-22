import { UITransform } from '../../cocos/2d';
import { pointerEventDispatcher } from '../../cocos/2d/event/pointer-event-dispatcher';
import { EventMouse, EventTouch, Touch } from '../../cocos/input/types';
import { InputEventType } from '../../cocos/input/types/event-enum';
import { Node } from '../../cocos/scene-graph/node';
import { NodeEventType } from '../../cocos/scene-graph/node-event';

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

describe('Pointer events and node visibility', () => {
    const targets: Node[] = [];

    function createTarget (hit = true): Node {
        const node = new Node();
        jest.spyOn(node.addComponent(UITransform), 'hitTest').mockReturnValue(hit);
        node.eventProcessor.setEnabled(true);
        targets.push(node);
        return node;
    }

    beforeEach(() => {
        jest.spyOn(UITransform.prototype, 'cameraPriority', 'get').mockReturnValue(0);
    });

    afterEach(() => {
        for (const target of targets) target.eventProcessor.destroy();
        targets.length = 0;
        jest.restoreAllMocks();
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
});
