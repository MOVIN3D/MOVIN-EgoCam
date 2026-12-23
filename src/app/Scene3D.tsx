import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { PARENTS, isLeftBone, isRightBone, viewHasPose } from '../core/tracin/take';
import { MOTION_COLORS } from './VideoPanels';
import { Session } from './session';
import { Character, makeCharacter, poseCharacter } from './character';

/** point cloud points nearer to the camera than this (metres) are hidden */
const CLIP_NEAR = 1.0;
/** how far the drawn EGO camera is tipped down from where the head faces, radians (the camera looks at the hands) */
const MOUNT_PITCH = 0.6;
/**
 * Most device pixels drawn per layout pixel. Past this a 3D view costs more than it shows: a 4K or Retina
 * screen with the window enlarged would otherwise ask for several times the pixels, in two views at once.
 */
const MAX_PIXEL_RATIO = 2;
/** nearest the EGO view comes to the EGO camera (metres behind it) */
const BACK_MIN = 0.2;

/**
 * What 3D views that stand side by side share, so that they show the same thing from the same place: how far
 * behind the EGO camera they sit, and where the free camera is (`cam`: position and the point it turns about;
 * the lens is the same in every view). A view tells the others when it moved.
 */
export interface ViewSync {
  back: number; cam: { pos: THREE.Vector3; target: THREE.Vector3 } | null;
  /** small copies of the two EGO pictures [left, right], made once per EGO frame (`tick`) for all views */
  eyes: { canvas: HTMLCanvasElement[]; tick: number };
  listeners: Set<(from: object, cam: { pos: THREE.Vector3; target: THREE.Vector3 } | null) => void>;
}
export const makeViewSync = (): ViewSync => ({ back: BACK_MIN, cam: null, eyes: { canvas: [], tick: -1 }, listeners: new Set() });

// The TRACIN world is right-handed with y up, like three.js, so no axis conversion is needed.
/** One 3D view of one motion of the take (`which`): its own, or the offline one. */
export function Scene3D({ session, slot, which = 'online', label, viewMode, sync, zoom = 1, showPoints, showCharacter, showEgo, egoCanvas, egoFrame, egoTick }: { session: Session; slot: number; which?: 'online' | 'offline'; label?: string; viewMode: 'ego' | 'free'; sync?: ViewSync; /** how much the whole app is enlarged on screen (it is laid out at 1600 x 900 and scaled to the window) */ zoom?: number; showPoints: boolean; showCharacter: boolean; showEgo: boolean; egoCanvas: [HTMLCanvasElement, HTMLCanvasElement] | null; egoFrame: number; egoTick: number }) {
  const host = useRef<HTMLDivElement>(null);
  const frustum = useRef<{ group: THREE.Group; planes: THREE.Mesh[] } | null>(null);
  const three = useRef<{ renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; bones: THREE.LineSegments; joints: THREE.Points; cloud: THREE.Points; requestRender: () => void } | null>(null);
  const take = session.tracin!;
  const viewPose = useRef<{ pos: THREE.Vector3; look: THREE.Vector3 } | null>(null);
  const defaulted = useRef(false);
  const controlsRef = useRef<OrbitControls | null>(null);
  // metres behind the EGO camera; the wheel changes it in EGO view. Starts as close as the wheel goes, which
  // leaves just the hands in the picture, as the wearer sees them.
  const ownSync = useRef<ViewSync | null>(null);
  const S = sync ?? (ownSync.current ??= makeViewSync());
  const modeRef = useRef<'ego' | 'free'>('ego');
  // set by the scene: put this view's free camera where the shared one is / make this view's camera the shared one
  const freeCam = useRef<{ take: () => void; give: () => void } | null>(null);
  // what the scene currently holds, so that playback only redoes what changed
  const shown = useRef({ sweep: -1, tick: -1, points: false });
  // room in the point cloud's buffers, in points: they are written into again for every sweep, not made anew
  const cloudRoom = useRef(0);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const fit = useRef<() => void>(() => {});
  const eyeTex = useRef<{ canvas: HTMLCanvasElement; tex: THREE.CanvasTexture }[]>([]);
  // the character is made on first use; `ready` re-runs the pose effect once it has loaded
  const character = useRef<Character | null>(null);
  const [ready, setReady] = useState(0);
  const resetView = () => {
    const t = three.current, c = controlsRef.current, p = viewPose.current;
    if (!t || !c || !p) return;
    t.camera.position.copy(p.pos).addScaledVector(p.look, -S.back);
    c.target.copy(p.pos).addScaledVector(p.look, 1.0);
    c.update();
    t.requestRender();
  };

  /** The view a take starts with when it is opened in Free view: from in front of the person, who is seen whole. */
  const outsideView = () => {
    const t = three.current, c = controlsRef.current, p = viewPose.current;
    if (!t || !c || !p) return;
    const ahead = new THREE.Vector3(p.look.x, 0, p.look.z);
    if (ahead.lengthSq() < 1e-6) ahead.set(0, 0, 1);
    ahead.normalize();
    const side = new THREE.Vector3(ahead.z, 0, -ahead.x);
    const middle = Math.max(0.6, p.pos.y * 0.58); // about the height of the hips, from that of the head
    c.target.set(p.pos.x, middle, p.pos.z);
    t.camera.position.copy(c.target).addScaledVector(ahead, 3.2).addScaledVector(side, 1.1).setY(middle + 0.75);
    c.update();
    t.requestRender();
  };

  useEffect(() => {
    defaulted.current = false;
    const el = host.current!;
    // 'high-performance': on a machine with two graphics chips (most laptops, Intel MacBooks) take the fast one;
    // the video is decoded on it as well
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x14161a);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 100);
    camera.position.set(3.5, 2.2, 5.5);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.9, 0);
    controls.update();
    scene.add(new THREE.GridHelper(10, 20, 0x3b4252, 0x23272e));
    // light for the character (the other objects are unlit)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x30343c, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(2, 5, 4);
    scene.add(sun);
    // capture area: 5 x 5 m centred on the (new) origin
    const area = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([[-2.5, 2.5], [2.5, 2.5], [2.5, -2.5], [-2.5, -2.5]].map(([x, z]) => new THREE.Vector3(x, 0.002, z))), new THREE.LineBasicMaterial({ color: 0x1f5fbf }));
    scene.add(area);
    const ft = take.meta?.capture?.floor_T as number[] | undefined;
    if (ft) {
      const sensor = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.12), new THREE.MeshBasicMaterial({ color: 0x7fb0f0 }));
      sensor.position.set(ft[3], ft[7], ft[11] + take.originShiftZ);
      scene.add(sensor);
      const dir = new THREE.ArrowHelper(new THREE.Vector3(0, 0, -1), sensor.position, 0.8, 0x7fb0f0); // the sensor looks towards -z
      scene.add(dir);
    }
    const nSeg = 53; // bones 2..54
    // the line skeleton, in the colours of the motion this view shows
    const makeSkeleton = () => {
      const pal = MOTION_COLORS[which];
      const boneGeo = new THREE.BufferGeometry();
      boneGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nSeg * 6), 3));
      const col = new Float32Array(nSeg * 6);
      for (let b = 2, k = 0; b < 55; b++, k++) {
        const c = new THREE.Color(isLeftBone(b) ? pal.left : isRightBone(b) ? pal.right : pal.body);
        col.set([c.r, c.g, c.b, c.r, c.g, c.b], k * 6);
      }
      boneGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const bones = new THREE.LineSegments(boneGeo, new THREE.LineBasicMaterial({ vertexColors: true }));
      bones.frustumCulled = false; bones.visible = false;
      scene.add(bones);
      const jointGeo = new THREE.BufferGeometry();
      jointGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(55 * 3), 3));
      const joints = new THREE.Points(jointGeo, new THREE.PointsMaterial({ color: which === 'online' ? 0xffffff : pal.body, size: 0.025 }));
      joints.frustumCulled = false; joints.visible = false;
      scene.add(joints);
      return { bones, joints };
    };
    const { bones, joints } = makeSkeleton();
    const cloudGeo = new THREE.BufferGeometry();
    const cloudMat = new THREE.PointsMaterial({ size: 0.02, vertexColors: true });
    // Points closer to the viewing camera than CLIP_NEAR are not drawn: up close they turn into large
    // squares that hide the scene. Only the point cloud is clipped; skeleton and EGO picture are not.
    cloudMat.onBeforeCompile = (shader) => {
      shader.uniforms.uClipNear = { value: CLIP_NEAR };
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'uniform float uClipNear;\nvoid main() {')
        .replace('#include <project_vertex>', '#include <project_vertex>\n  if (-mvPosition.z < uClipNear) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);');
    };
    const cloud = new THREE.Points(cloudGeo, cloudMat);
    cloud.frustumCulled = false;
    scene.add(cloud);
    // EGO camera: a frustum on the head with the EGO picture on its far plane. The mount is not
    // calibrated, so the pose is an estimate (forehead, pitched down towards the hands).
    // Both eyes are shown: two frusta 80 mm apart (the EYE2 Pro baseline), their pictures side by side.
    const D = 0.45, PW = 0.42, PH = PW * (1200 / 1920), GAP = 0.012, EYE = 0.04;
    const fr = new THREE.Group();
    const planes: THREE.Mesh[] = [];
    for (const side of [-1, 1]) { // -1 = left eye, +1 = right eye (camera x points right)
      const cx = side * (PW / 2 + GAP / 2);
      const c = [[cx - PW / 2, PH / 2], [cx + PW / 2, PH / 2], [cx + PW / 2, -PH / 2], [cx - PW / 2, -PH / 2]].map(([x, y]) => new THREE.Vector3(x, y, -D));
      const o = new THREE.Vector3(side * EYE, 0, 0);
      fr.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([o, c[0], o, c[1], o, c[2], o, c[3], c[0], c[1], c[1], c[2], c[2], c[3], c[3], c[0]]), new THREE.LineBasicMaterial({ color: 0xfb923c })));
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(PW, PH), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }));
      plane.position.set(cx, 0, -D);
      fr.add(plane);
      planes.push(plane);
    }
    fr.visible = false;
    scene.add(fr);
    frustum.current = { group: fr, planes };
    // Camera, pose, and point cloud updates can all request a draw before the next repaint.
    let renderFrame: number | null = null;
    let disposed = false;
    const requestRender = () => {
      if (disposed || renderFrame !== null) return;
      renderFrame = requestAnimationFrame(() => {
        renderFrame = null;
        renderer.render(scene, camera);
      });
    };
    const resize = () => {
      if (disposed) return;
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      // The app is scaled to the window as a whole, so a layout pixel is `zoom` CSS pixels on screen: draw as many
      // pixels as are shown, no fewer (blurred when the window is large) and no more than MAX_PIXEL_RATIO
      renderer.setPixelRatio(Math.min(MAX_PIXEL_RATIO, Math.max(0.5, window.devicePixelRatio * zoomRef.current)));
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%'; renderer.domElement.style.height = '100%';
      camera.aspect = w / h; camera.updateProjectionMatrix(); requestRender();
    };
    const ro = new ResizeObserver(resize);
    fit.current = resize;
    ro.observe(el);
    // views side by side move together: a free camera moved here is copied by the others, and the distance
    // behind the EGO camera is one number for all of them
    const me = {};
    let copying = false;
    const give = () => { S.cam = { pos: camera.position.clone(), target: controls.target.clone() }; S.listeners.forEach((fn) => fn(me, S.cam)); };
    controls.addEventListener('change', () => { requestRender(); if (!copying && modeRef.current === 'free') give(); });
    const onOther = (from: object, cam: { pos: THREE.Vector3; target: THREE.Vector3 } | null) => {
      if (from === me) return;
      if (!cam) { if (modeRef.current === 'ego') resetView(); return; }
      copying = true; camera.position.copy(cam.pos); controls.target.copy(cam.target); controls.update(); copying = false;
      requestRender();
    };
    S.listeners.add(onOther);
    freeCam.current = { give, take: () => { if (S.cam) onOther({}, S.cam); } };
    controlsRef.current = controls;
    // EGO view: orbiting is off, but the wheel still zooms along the viewing direction
    renderer.domElement.addEventListener('wheel', (e) => {
      if (modeRef.current !== 'ego') return;
      e.preventDefault();
      S.back = Math.max(BACK_MIN, Math.min(12, S.back * Math.exp(e.deltaY * 0.0012)));
      resetView();
      S.listeners.forEach((fn) => fn(me, null));
    }, { passive: false });
    // The EGO pictures in the scene are small: a 480 x 300 copy is uploaded instead of the 1920 x 1200 panel canvas.
    // The small copies are shared by the views side by side, so each EGO frame is scaled down once, not per view.
    eyeTex.current = planes.map((plane, k) => {
      const canvas = (S.eyes.canvas[k] ??= Object.assign(document.createElement('canvas'), { width: 480, height: 300 }));
      const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace;
      // no mipmaps: they would be built again on every upload, 30 times a second, for a picture shown near its own size
      tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
      (plane.material as THREE.MeshBasicMaterial).map = tex;
      return { canvas, tex };
    });
    shown.current = { sweep: -1, tick: -1, points: false };
    cloudRoom.current = 0;
    character.current = null;
    three.current = { renderer, scene, camera, bones, joints, cloud, requestRender };
    if (import.meta.env.DEV) ((window as any).__cams ??= {})[which] = camera; // development aid: the cameras of the views
    resize();
    return () => {
      disposed = true;
      if (renderFrame !== null) cancelAnimationFrame(renderFrame);
      S.listeners.delete(onOther);
      ro.disconnect();
      controls.dispose();
      eyeTex.current.forEach((e) => e.tex.dispose());
      eyeTex.current = [];
      renderer.dispose();
      el.removeChild(renderer.domElement);
      three.current = null;
    };
  }, [take, which]);

  // load the character the first time it is asked for (per scene)
  useEffect(() => {
    const t = three.current;
    if (!t || !showCharacter || character.current) return;
    let cancelled = false;
    makeCharacter().then((c) => {
      if (cancelled || three.current !== t) return;
      c.root.visible = false;
      character.current = c;
      t.scene.add(c.root);
      setReady((n) => n + 1);
    }).catch((e) => session.errors.push(`Character: ${(e as Error).message}`));
    return () => { cancelled = true; };
  }, [take, which, showCharacter]);

  useEffect(() => {
    const t = three.current;
    if (!t) return;
    let cancelled = false;
    const dz = take.originShiftZ; // old-origin takes are shown at the new origin
    // the motion this view shows: the character wears it, and the EGO camera and the EGO view follow its head
    const main = (which === 'offline' ? take.offline : null) ?? take.online;
    const has = viewHasPose(main, slot);
    // no pose: draw nothing instead of holding the last one. The character replaces the line skeleton.
    const ch = character.current;
    const withChar = showCharacter && !!ch;
    if (ch) ch.root.visible = withChar && poseCharacter(ch, main, slot, take.originShiftZ);
    t.bones.visible = t.joints.visible = has && !withChar;
    if (has) {
      const j = main.joints.subarray(slot * 165, slot * 165 + 165);
      const bp = t.bones.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let b = 2, k = 0; b < 55; b++, k++) {
        const p = PARENTS[b];
        bp.setXYZ(k * 2, j[p * 3], j[p * 3 + 1], j[p * 3 + 2] + dz);
        bp.setXYZ(k * 2 + 1, j[b * 3], j[b * 3 + 1], j[b * 3 + 2] + dz);
      }
      bp.needsUpdate = true;
      const jp = t.joints.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let b = 1; b < 55; b++) jp.setXYZ(b, j[b * 3], j[b * 3 + 1], j[b * 3 + 2] + dz);
      jp.setXYZ(0, j[3], j[4], j[5] + dz);
      jp.needsUpdate = true;
    }
    // estimated EGO camera pose from the head
    const fz = frustum.current;
    if (fz) {
      fz.group.visible = showEgo && has && !!egoCanvas && egoFrame >= 0;
      if (!fz.group.visible) shown.current.tick = -1; // pictures are not updated while hidden: refresh when shown again
      if (has) {
        const j = main.joints.subarray(slot * 165, slot * 165 + 165), R = main.headRot.subarray(slot * 9, slot * 9 + 9);
        const V = (b: number) => new THREE.Vector3(j[b * 3], j[b * 3 + 1], j[b * 3 + 2]);
        // The EGO camera is drawn fixed to the head: it turns, nods and tilts exactly as the Head bone does. The head's
        // axes are its own right-handed frame (y up, z forward: the rest pose faces +z). Nothing else is used: no
        // IMU, no guess from the feet. The mount itself is not calibrated, so the camera is put on the forehead and
        // tipped down by MOUNT_PITCH towards the hands; that tilt is a constant of the drawing, not a measurement.
        const Y = new THREE.Vector3(R[3], R[4], R[5]), Z = new THREE.Vector3(R[6], R[7], R[8]);
        const look = Z.clone().multiplyScalar(Math.cos(MOUNT_PITCH)).addScaledVector(Y, -Math.sin(MOUNT_PITCH));
        const up = Y.clone().multiplyScalar(Math.cos(MOUNT_PITCH)).addScaledVector(Z, Math.sin(MOUNT_PITCH));
        const right = look.clone().cross(up);
        const pos = V(8).addScaledVector(Y, 0.1).addScaledVector(Z, 0.1);
        pos.z += dz;
        fz.group.position.copy(pos);
        fz.group.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, look.clone().negate()));
        if (fz.group.visible && shown.current.tick !== egoTick) {
          shown.current.tick = egoTick;
          const fresh = S.eyes.tick !== egoTick; // the first view to see this EGO frame makes the small copies
          S.eyes.tick = egoTick;
          eyeTex.current.forEach((e, k) => { // [left, right]
            if (fresh) e.canvas.getContext('2d')!.drawImage(egoCanvas![k], 0, 0, e.canvas.width, e.canvas.height);
            e.tex.needsUpdate = true;
          });
        }
        // Default viewpoint: some distance behind the viewing direction, looking along it. Set once
        // per take (and again on double click); after that the user orbits freely.
        viewPose.current = { pos: pos.clone(), look: look.clone() };
        // 'ego' keeps the camera behind the viewing direction on every frame; 'free' leaves it to the user
        if (viewMode === 'ego') { defaulted.current = true; resetView(); }
        else if (!defaulted.current) { defaulted.current = true; outsideView(); }
      }
    }
    const sweep = slot >= 0 ? take.slots.sweepId[slot] : -1;
    if (!showPoints || slot < 0) { t.cloud.visible = false; shown.current.sweep = -1; }
    t.requestRender();
    if (showPoints && slot >= 0 && sweep !== shown.current.sweep) take.pointsAt(slot).then((pc) => {
      if (cancelled || three.current !== t) return;
      shown.current.sweep = sweep;
      if (!pc) { t.cloud.visible = false; t.requestRender(); return; }
      // The buffers are kept and written into again: a new pair for each of the 20 sweeps a second would leave
      // megabytes of graphics memory behind until the garbage collector got to them.
      const geo = t.cloud.geometry;
      if (pc.count > cloudRoom.current) {
        cloudRoom.current = Math.ceil(pc.count * 1.25);
        geo.dispose();
        for (const name of ['position', 'color']) {
          const a = new THREE.BufferAttribute(new Float32Array(cloudRoom.current * 3), 3);
          a.setUsage(THREE.DynamicDrawUsage);
          geo.setAttribute(name, a);
        }
      }
      const pa = geo.getAttribute('position') as THREE.BufferAttribute, ca = geo.getAttribute('color') as THREE.BufferAttribute;
      const pos = pa.array as Float32Array, col = ca.array as Float32Array;
      for (let i = 0; i < pc.count; i++) {
        pos[i * 3] = pc.xyz[i * 3]; pos[i * 3 + 1] = pc.xyz[i * 3 + 1]; pos[i * 3 + 2] = pc.xyz[i * 3 + 2] + dz;
        const v = pc.intensity ? 0.25 + (pc.intensity[i] / 255) * 0.75 : 0.8; // format 2 has no intensity
        const o = i * 3;
        if (i < pc.personCount) { col[o] = 1.0; col[o + 1] = 0.85; col[o + 2] = 0.2; } // points of the tracked person come first
        else { col[o] = 0.35 * v; col[o + 1] = 0.6 * v; col[o + 2] = 0.9 * v; }
      }
      for (const a of [pa, ca]) { a.clearUpdateRanges(); a.addUpdateRange(0, pc.count * 3); a.needsUpdate = true; }
      geo.setDrawRange(0, pc.count);
      t.cloud.visible = true;
      t.requestRender();
    });
    return () => { cancelled = true; };
  }, [take, which, slot, showPoints, showCharacter, showEgo, ready, egoCanvas, egoFrame, egoTick, viewMode, take.shown]);

  // the window was resized: the app is shown larger or smaller, so the view is drawn with more or fewer pixels
  useEffect(() => { fit.current(); }, [zoom]);

  useEffect(() => {
    modeRef.current = viewMode;
    if (controlsRef.current) controlsRef.current.enabled = viewMode === 'free';
    // Free view starts from one camera for all views: where the first view stands when it is switched on. A view
    // that joins later (the offline one, when it is shown) takes the camera the others already have.
    if (viewMode !== 'free') S.cam = null;
    else if (which === 'online' && !S.cam) freeCam.current?.give();
    else freeCam.current?.take();
  }, [viewMode, take, which]);

  // no panel of its own: the 3D panel holds one of these, or two side by side, each named in its corner
  const noPose = slot >= 0 && !viewHasPose((which === 'offline' ? take.offline : null) ?? take.online, slot);
  return <div className="scene-view">
    <div className="scene-host" ref={host} />
    {(label || noPose) && <span className="view-label">{label && <><i style={{ background: MOTION_COLORS[which].body }} />{label}</>}{noPose ? `${label ? ' · ' : ''}no pose` : ''}</span>}
  </div>;
}
