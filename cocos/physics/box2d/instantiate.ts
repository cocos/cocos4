import { Game, game } from '../../game';
import { selector } from '../framework/physics-selector';
import { waitForBox2D3 } from './box2d-loader';
import { Box2DWorld } from './box2d-world';
import { Box2DRigidBody } from './box2d-rigid-body';
import { Box2DBoxShape, Box2DCapsuleShape, Box2DConeShape, Box2DCylinderShape, Box2DSphereShape } from './box2d-shape';

game.once(Game.EVENT_PRE_SUBSYSTEM_INIT, () => {
    selector.register('box2d', {
        PhysicsWorld: Box2DWorld,
        RigidBody: Box2DRigidBody,
        BoxShape: Box2DBoxShape,
        SphereShape: Box2DSphereShape,
        CapsuleShape: Box2DCapsuleShape,
        CylinderShape: Box2DCylinderShape,
        ConeShape: Box2DConeShape,
    });
});

game.onPreSubsystemInitDelegate.add(async () => {
    if (selector.id === 'box2d') {
        await waitForBox2D3();
    }
});
