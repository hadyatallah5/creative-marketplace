import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The product over the live camera, without ARCore.
 *
 * Android phones that are not ARCore-supported report WebXR and canActivateAR as available
 * and then never start a session, which reads as a dead button. This path does not ask the
 * system for AR at all: it opens the rear camera in the page and draws the same GLB over the
 * video. It is a presentation layer, not tracking.
 *
 * Everything here drives the camera-orbit attribute directly instead of trusting the
 * viewer's defaults inside an overlay: one finger drags to rotate, two fingers pinch to
 * size, the phone's orientation turns the model, and there are on-screen buttons for all of
 * it so a live demo survives a sensor that never fires or a touch that never lands.
 */
const MIN_RADIUS = 60;
const MAX_RADIUS = 240;
// The polar angle: 90 is eye level, below 90 looks down, above 90 looks up from under the
// floor. Keep it in a narrow band around the horizon so the chair always stands on its legs
// and no gesture, button or sensor reading can turn it upside down.
const MIN_POLAR = 76;
const MAX_POLAR = 92;
const clampPolar = (value) => Math.max(MIN_POLAR, Math.min(MAX_POLAR, value));

export default function CameraView({ src, poster, name, onClose, onUnavailable }) {
  const videoRef = useRef(null);
  const viewerRef = useRef(null);
  const [status, setStatus] = useState('starting');
  const [sensor, setSensor] = useState('no events yet');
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
    // One choke point: every path (drag, pinch, sensor, buttons) ends here, so the clamp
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

  // Orientation: relative to where the view opened, so the model holds its place.
  useEffect(() => {
    let base = null;
    let seen = 0;
    function onOrient(event) {
      const alpha = event.alpha;
      const beta = event.beta;
      seen += 1;
      if (alpha === null || alpha === undefined) {
        setSensor(`events ${seen}, alpha null`);
        return;
      }
      const screenAngle = (screen.orientation && screen.orientation.angle) || 0;
      if (base === null) {
        base = { alpha, beta: beta ?? 0 };
        setSensor(`events ${seen}, base set (alpha ${alpha.toFixed(0)})`);
        return;
      }
      let delta = alpha - base.alpha;
      // alpha wraps at 360: take the short way round.
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      yaw.current = 35 - delta - screenAngle;
      if (beta !== null && beta !== undefined) {
        // Only a nudge of tilt from the sensor: the turn is what should read.
        pitch.current = clampPolar(78 - ((beta - base.beta) * 0.15));
      }
      setSensor(`events ${seen}, alpha ${alpha.toFixed(0)} beta ${beta === null || beta === undefined ? 'null' : beta.toFixed(0)}`);
      apply();
    }
    window.addEventListener('deviceorientationabsolute', onOrient, true);
    window.addEventListener('deviceorientation', onOrient, true);
    // iOS gates the sensor behind a permission prompt; Android does not need one.
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission().catch(() => {});
    }
    return () => {
      window.removeEventListener('deviceorientationabsolute', onOrient, true);
      window.removeEventListener('deviceorientation', onOrient, true);
    };
  }, [apply]);

  // Touch and mouse: one pointer rotates, two pointers pinch.
  useEffect(() => {
    const surface = viewerRef.current;
    if (!surface) return undefined;
    const pointers = new Map();
    let startDistance = 0;
    let startRadius = radius.current;
    let last = null;

    const distance = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    function down(event) {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        startDistance = distance();
        startRadius = radius.current;
      }
      last = { x: event.clientX, y: event.clientY };
    }
    function move(event) {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size >= 2 && startDistance > 0) {
        radius.current = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, (startRadius * startDistance) / distance()));
        apply();
        return;
      }
      if (!last) return;
      // One finger puts the product where he wants it. Turning lives on the buttons and on
      // the sensor, so a drag never changes the angle.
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

  const nudge = (dyaw = 0, dradius = 0) => {
    yaw.current += dyaw;
    pitch.current = clampPolar(pitch.current);
    radius.current = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, radius.current + dradius));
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
        interaction-prompt="none"
        style={{ background: 'transparent', width: '100%', height: '100%', touchAction: 'none' }}
      />
      <div className="cam-controls">
        <button
          type="button"
          className="cam-ctl cam-ctl-word"
          aria-label="recentre"
          onClick={() => {
            pos.current = { x: 0, y: 0 };
            applyPan();
          }}
        >
          وسط
        </button>
        <button type="button" className="cam-ctl" aria-label="rotate left" onClick={() => nudge(20)}>
          ↺
        </button>
        <button type="button" className="cam-ctl" aria-label="smaller" onClick={() => nudge(0, 20)}>
          −
        </button>
        <button type="button" className="cam-ctl" aria-label="bigger" onClick={() => nudge(0, -20)}>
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
        {orbitLabel} · {sensor} · camera {status}
      </div>
    </div>
  );
}
