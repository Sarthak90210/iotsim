// The hole pattern is the same in the hand and on the board. Only the mounted
// model is turned upright. Its origin is the middle of the inserted row.
import * as T from 'three';
import { M, mat, box, rbox, cyl, live } from './kit.js';

const rows = new Set('oled bme280 mpu clock4 irrx flame sound hall tilt touchpad rtc waterlevel pir encoder joystick gas rfid matrix tft relay'.split(' '));
const half = Math.PI / 2;
const xyz = p => new T.Vector3(...p);
const clean = x => Math.abs(x) < 1e-6 ? 0 : x;

// A straight header uses a right-angle socket strip. The MPU can still be
// tilted, so it has individual flexible links between socket and fixed legs.
function sockets(root, body, row, legs, lean) {
  const flex = [];
  row.forEach(({ at }, i) => {
    const [x,y,z] = at, u = legs[i].at[0];
    const owner = lean || body;
    owner.add(rbox(2.5, 6.6, 2.5, .15, M.housing, x, y+3.32, z, 1),
      box(1.12, .08, 1.2, M.brass, x, y+6.62, z));
    root.add(box(.64, 7.45, .64, M.gold, u, -1.53, 0),
      cyl(.45, .5, M.gold, u, -5.48, 0, .2, 4).rotateX(Math.PI).rotateY(Math.PI/4));
    if (lean) {
      root.add(rbox(2.48, 2.54, 2.5, .18, M.housing, u, 1.27, 0, 1));
      const wire = live(cyl(.38, 1, i === 0 ? mat('#b72926') : M.black, 0, 0, 0, .38, 10));
      root.add(wire);
      flex.push(() => {
        const a = new T.Vector3(u, 2, 0), end = new T.Vector3(x, y+6.62, z).applyMatrix4(lean.matrix).applyMatrix4(body.matrix);
        wire.position.lerpVectors(a, end, .5);
        wire.scale.y = end.distanceTo(a);
        wire.quaternion.setFromUnitVectors(new T.Vector3(0,1,0), end.sub(a).normalize());
      });
    } else {
      root.add(box(.64, 1.75, .64, M.gold, u, 2.91, 0));
    }
  });
  return () => { lean.updateMatrix(); for (const draw of flex) draw(); };
}

export function mount(model, group, spec) {
  const kind = spec.kind;
  if (!rows.has(kind)) {
    const v = model(group, spec);
    if (kind === 'sonar' || kind === 'dht') v.singleRow = true;
    return v;
  }
  const seated = spec.pose.y > 0, body = seated ? new T.Group() : group;
  const v = model(body, spec), n = kind === 'matrix' ? 5 : kind === 'relay' ? 3 : v.pins.length;
  const row = v.pins.slice(0, n), first = row[0], dir = first.dir, socket = !dir;
  const yaw = socket ? Math.PI : Math.atan2(-dir[0], dir[2]);
  const rot = new T.Matrix4().makeRotationX(half).multiply(new T.Matrix4().makeRotationY(yaw));
  const mid = xyz(first.at).lerp(xyz(row.at(-1).at), .5).applyMatrix4(rot);
  const legs = row.map(pin => ({
    ...pin, at: [clean(xyz(pin.at).applyMatrix4(rot).x - mid.x), .9, 0],
    dir: [0,1,0], fit: 'joint', probe: 1.3,
  }));
  Object.assign(v, { legs: true, singleRow: true, legPins: legs });
  if (!seated) return v;

  // A side header on the clock reports its tip. The others report the
  // housing exit. Leave the insulation above the breadboard face.
  const height = socket ? (kind === 'mpu' ? 12 : 3.65) : kind === 'clock4' ? -4.3 : kind === 'gas' ? 1 : kind === 'relay' ? 2.25 : .48;
  body.setRotationFromMatrix(rot);
  body.position.set(-mid.x, height-mid.y, -mid.z - (socket ? 6.45 : 0));
  body.updateMatrix(); group.add(body);
  v.pins = legs.concat(v.pins.slice(n).map(pin => ({
    ...pin, at: xyz(pin.at).applyMatrix4(body.matrix).toArray(), dir: xyz(pin.dir).transformDirection(rot).toArray(),
  })));
  v.hull = v.hull.flatMap(([w,h,d,x,y,z]) => {
    const size = xyz([w,h,d]).applyMatrix4(rot).toArray().map(Math.abs);
    const center = xyz([x,y,z]).applyMatrix4(body.matrix).toArray();
    const low = Math.max(0, center[1] - size[1]/2), high = center[1] + size[1]/2;
    return high > low ? [[size[0], high-low, size[2], center[0], (low+high)/2, center[2]]] : [];
  });
  if (socket) {
    const lean = kind === 'mpu' ? v.control.mesh.parent : null;
    const draw = sockets(group, body, row, legs, lean);
    v.hull.push([2.54*n, height+1.25, 2.54, 0, (height+1.25)/2, 0]);
    if (lean) {
      for (const pin of legs) pin.frame = group;
      const update = v.update;
      v.update = s => { update(s); draw(); };
      draw();
    }
  }
  if (kind === 'encoder' || kind === 'pir') v.face = body;
  return v;
}
