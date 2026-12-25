import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The product over the live camera, without ARCore.
 *
 * Android phones that are not ARCore-supported report WebXR and canActivateAR as available
 * and then never start a session, which reads as a dead button. This path does not ask the
 * system for AR at all: it opens the rear camera in the page and draws the same GLB over the
 * video. It is a presentation layer, not tracking, and it is inert until it is touched.
 *
 * Everything here drives the camera-orbit attribute directly instead of trusting the
 * viewer's defaults inside an overlay: one finger drags to place the product, two fingers
 * pinch to size it, and the on-screen buttons turn it. The phone's own orientation is
 * deliberately not read: the model must sit still in the room unless he touches the screen,
 * and a model that sways whenever the hand holding the phone moves is worse than no motion
 * at all.
 */
// How close and how far the product can be taken: right up to the camera, or small enough
// to sit on a table across the room.
const MIN_RADIUS = 25;
const MAX_RADIUS = 400;
// The polar angle: 90 is eye level, smaller looks down on the top, larger looks up at the
// underside. The band stops short of 0 and 180, so top and bottom views are reachable and a
// full inversion, where the model lies on its back, is not.
const MIN_POLAR = 40;
const MAX_POLAR = 140;
const clampPolar = (value) => Math.max(MIN_POLAR, Math.min(MAX_POLAR, value));

export default function CameraView({ src, poster, name, onClose, onUnavailable }) {
  const videoRef = useRef(null);
  const viewerRef = useRef(null);
  const [status, setStatus] = useState('starting');
  const [orbitLabel, setOrbitLabel] = useState('35° 78° 105%');

  const yaw = useRef(35);
  const pitch = useRef(78);
  const radius = useRef(105);
  // Where he has put the product in the frame, in pixels from the centre. One finger drags
  // it there, the way you would place a real object; it can never leave the frame.
  const pos = useRef({ x: 0, y: 0 });

  const applyPan = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const limitX = window.innerWidth * 0.34;
    const limitY = window.innerHeight * 0.34;
    pos.current.x = Math.max(-limitX, Math.min(limitX, pos.current.x));
    pos.current.y = Math.max(-limitY, Math.min(limitY, pos.current.y));
    viewer.style.transform = `translate(${pos.current.x.toFixed(1)}px, ${pos.current.y.toFixed(1)}px)`;
  }, []);

  const apply = useCallback(() => {
    // One choke point: every path (drag, pinch, buttons) ends here, so the clamp
    // cannot be bypassed by whichever input arrives last.
    pitch.current = clampPolar(pitch.current);
    const viewer = viewerRef.current;
    const value = `${yaw.current.toFixed(1)}deg ${pitch.current.toFixed(1)}deg ${radius.current.toFixed(1)}%`;
    if (viewer) viewer.setAttribute('camera-orbit', value);
    setOrbitLabel(value.replace('deg', '°').replace('deg', '°'));
  }, []);

  // Camera
  useEffect(() => {
    let stream = null;
    let cancelled = false;
    async function open() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera API');
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => {});
        setStatus('live');
      } catch (err) {
        if (cancelled) return;
        setStatus('unavailable');
        onUnavailable?.(err?.message || 'camera unavailable');
      }
    }
    open();
    return () => {
      cancelled = true;
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [onUnavailable]);

  // Touch and mouse: one pointer places the product, two pointers scale and twist it.
  useEffect(() => {
    const surface = viewerRef.current;
    if (!surface) return undefined;
    const pointers = new Map();
    let startDistance = 0;
    let startRadius = radius.current;
    let startAngle = 0;
    let startYaw = yaw.current;
    let startMidY = 0;
    let startPitch = pitch.current;
    let last = null;

    const pair = () => [...pointers.values()];
    const distance = () => {
      const [a, b] = pair();
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    // The angle of the line between the two fingers: its change is the twist.
    const angle = () => {
      const [a, b] = pair();
      return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    };
    function down(event) {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        startDistance = distance();
        startRadius = radius.current;
        startAngle = angle();
        startYaw = yaw.current;
        const [a, b] = pair();
        startMidY = (a.y + b.y) / 2;
        startPitch = pitch.current;
      }
      last = { x: event.clientX, y: event.clientY };
    }
    function move(event) {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size >= 2 && startDistance > 0) {
        // Two fingers do both at once: spreading them scales, twisting them turns.
        radius.current = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, (startRadius * startDistance) / distance()));
        let turned = angle() - startAngle;
        if (turned > 180) turned -= 360;
        if (turned < -180) turned += 360;
        yaw.current = startYaw - turned;
        // Moving both fingers up or down tilts the view, in the same gesture.
        const [p1, p2] = pair();
        const midY = (p1.y + p2.y) / 2;
        pitch.current = clampPolar(startPitch + (midY - startMidY) * 0.35);
        apply();
        return;
      }
      if (!last) return;
      // One finger puts the product where he wants it. Turning lives on the buttons, so a
      // drag never changes the angle.
      pos.current.x += event.clientX - last.x;
      pos.current.y += event.clientY - last.y;
      last = { x: event.clientX, y: event.clientY };
      applyPan();
    }
    function up(event) {
      pointers.delete(event.pointerId);
      if (pointers.size < 2) startDistance = 0;
      last = pointers.size ? [...pointers.values()][0] : null;
    }
    surface.addEventListener('pointerdown', down);
    surface.addEventListener('pointermove', move);
    surface.addEventListener('pointerup', up);
    surface.addEventListener('pointercancel', up);
    surface.addEventListener('pointerleave', up);
    return () => {
      surface.removeEventListener('pointerdown', down);
      surface.removeEventListener('pointermove', move);
      surface.removeEventListener('pointerup', up);
      surface.removeEventListener('pointercancel', up);
      surface.removeEventListener('pointerleave', up);
    };
  }, [apply]);

  const nudge = (dyaw = 0, zoomFactor = 1) => {
    yaw.current += dyaw;
    pitch.current = clampPolar(pitch.current);
    // Multiplicative steps: from 25% to 400% in a handful of taps, not twenty.
    radius.current = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, radius.current * zoomFactor));
    apply();
  };

  return (
    <div className="cam-view">
      <video ref={videoRef} className="cam-video" playsInline muted autoPlay />
      {status === 'unavailable' && (
        <p className="cam-note" dir="rtl" lang="ar">
          مش قادرين نفتح الكاميرا. المعاينة ثلاثية الأبعاد تحت شغالة عادي.
        </p>
      )}
      <model-viewer
        ref={viewerRef}
        src={src}
        poster={poster}
        alt={name}
        environment-image="neutral"
        exposure="1.05"
        shadow-intensity="0.5"
        shadow-softness="0.9"
        camera-orbit="35deg 78deg 105%"
        min-camera-orbit="auto auto 25%"
        max-camera-orbit="auto auto 400%"
        interaction-prompt="none"
        style={{ background: 'transparent', width: '100%', height: '100%', touchAction: 'none' }}
      />
      <div className="cam-controls">
        <button
          type="button"
          className="cam-ctl cam-ctl-word"
          aria-label="recentre"
          onClick={() => {
            // Recentre means "back to how it opened": middle of the frame and its own size,
            // so a big pinch cannot leave him stuck zoomed into a corner at the defense.
            pos.current = { x: 0, y: 0 };
            radius.current = 105;
            applyPan();
            apply();
          }}
        >
          وسط
        </button>
        <button type="button" className="cam-ctl" aria-label="rotate left" onClick={() => nudge(20)}>
          ↺
        </button>
        <button type="button" className="cam-ctl" aria-label="smaller" onClick={() => nudge(0, 1.3)}>
          −
        </button>
        <button type="button" className="cam-ctl" aria-label="bigger" onClick={() => nudge(0, 0.77)}>
          +
        </button>
        <button type="button" className="cam-ctl" aria-label="rotate right" onClick={() => nudge(-20)}>
          ↻
        </button>
      </div>
      <div className="cam-bar">
        <span className="cam-hint" dir="rtl" lang="ar">
          اسحب بإصبع لتحريك المنتج، وبإصبعين للتحجيم، والزرار للف
        </span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
          إغلاق
        </button>
      </div>
      <div className="cam-diag" dir="ltr">
        {orbitLabel} · camera {status}
      </div>
    </div>
  );
}
