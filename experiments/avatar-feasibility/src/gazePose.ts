import * as THREE from 'three';
/** Apply screen/world-axis motion over an animated bone, including rotated parents. */
export function applyWorldGaze(node:THREE.Object3D,yaw:number,pitch:number):void {
 const parent=node.parent?.getWorldQuaternion(new THREE.Quaternion())??new THREE.Quaternion();
 const world=new THREE.Quaternion().setFromEuler(new THREE.Euler(-pitch,yaw,0,'YXZ'));
 const local=parent.clone().invert().multiply(world).multiply(parent);
 node.quaternion.premultiply(local).normalize();node.updateWorldMatrix(false,true);
}
