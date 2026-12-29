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
 * viewer's defaults inside an overlay: one finger turns the product on both axes the way the
 * plain 3D preview does, two fingers pinch to size it and drag to place it, and the on-screen
 * buttons turn it a step at a time. The phone's own orientation is deliberately not read: the
 * model must sit still in the room unless he touches the screen, and a model that sways
 * whenever the hand holding the phone moves is worse than no motion at all.
 */
// How close and how far the product can be taken: right up to the camera, or small enough
// to sit on a table across the room.
const MIN_RADIUS = 25;
const MAX_RADIUS = 400;
// The polar angle: 90 is eye level, 0 looks straight down on the top, 180 looks straight up
// at the underside. It runs the whole way, the same freedom the plain 3D preview gives, so he
// can tip the product right over. The half-degree margin keeps the camera off the exact poles,
// where the view is degenerate.
const MIN_POLAR = 0.5;
const MAX_POLAR = 179.5;
// One finger turns the product at this many degrees per pixel of drag, on both axes.
const TURN_PER_PIXEL = 0.55;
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
    let startMid = { x: 0, y: 0 };
    let startPos = { x: 0, y: 0 };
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
        startMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        // Two fingers place the product too: their midpoint carries it, from where it was
        // when the second finger landed.
        startPos = { ...pos.current };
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
        // Moving both fingers places the product, in the same gesture: the midpoint's
        // travel is the product's travel, and the clamp keeps it in the frame.
        const [p1, p2] = pair();
        pos.current.x = startPos.x + ((p1.x + p2.x) / 2 - startMid.x);
        pos.current.y = startPos.y + ((p1.y + p2.y) / 2 - startMid.y);
        applyPan();
        apply();
        return;
      }
      if (!last) return;
      // One finger turns it, on both axes, the way the plain 3D preview does: drag sideways
      // to spin it round, drag up or down to tip it over. Nothing here is limited to a band
      // short of the poles.
      yaw.current -= (event.clientX - last.x) * TURN_PER_PIXEL;
      pitch.current = clampPolar(pitch.current - (event.clientY - last.y) * TURN_PER_PIXEL);
      last = { x: event.clientX, y: event.clientY };
      apply();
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

  // Capture: the picture he keeps is what he sees, so it is the camera frame and the
  // model's own render drawn into one canvas, at the screen's resolution. Drawing the video
  // into a canvas does not taint it (a getUserMedia stream is same-origin media), and the
  // model comes from our own /uploads, so both layers stay readable. If either layer cannot
  // be read the button says so instead of saving a blank picture.
  const [captureState, setCaptureState] = useState('idle');
  const [captureNote, setCaptureNote] = useState('');
  const capturing = captureState === 'working';

  const capture = async () => {
    const viewer = viewerRef.current;
    const video = videoRef.current;
    if (!viewer || !video || status !== 'live') {
      setCaptureState('error');
      setCaptureNote('الكاميرا مش شغالة، مفيش صورة تتاخد');
      return;
    }
    setCaptureState('working');
    setCaptureNote('');
    try {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(window.innerWidth * dpr);
      const height = Math.round(window.innerHeight * dpr);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);

      // 1. The camera frame, cropped exactly the way object-fit: cover crops it on screen.
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) throw new Error('camera frame is not ready');
      const scale = Math.max(width / vw, height / vh);
      const drawW = vw * scale;
      const drawH = vh * scale;
      ctx.drawImage(video, (width - drawW) / 2, (height - drawH) / 2, drawW, drawH);

      // 2. The model, at the box it occupies on screen. getBoundingClientRect carries the
      // drag offset, so a model he has moved sits where he put it in the picture too.
      const layer = viewer.toDataURL('image/png');
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('model layer could not be read'));
        i.src = layer;
      });
      const rect = viewer.getBoundingClientRect();
      ctx.drawImage(img, rect.left * dpr, rect.top * dpr, rect.width * dpr, rect.height * dpr);

      // 3. A blank or single-colour frame means something failed quietly; refuse to hand it
      // over rather than save a black rectangle he will only notice later.
      const probe = document.createElement('canvas');
      probe.width = 32;
      probe.height = 32;
      probe.getContext('2d').drawImage(canvas, 0, 0, 32, 32);
      const pixels = probe.getContext('2d').getImageData(0, 0, 32, 32).data;
      let min = 255;
      let max = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const v = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      if (max - min < 6) throw new Error('the captured frame is blank');

      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode the picture'))), 'image/png');
      });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      const safe = (name || 'product').toString().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'product';
      const filename = `creative-${safe}-${stamp}.png`;
      const file = new File([blob], filename, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: name || 'Creative' });
        setCaptureState('shared');
        setCaptureNote('اتفتحت قائمة المشاركة');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setCaptureState('saved');
      setCaptureNote('اتحفظت الصورة');
    } catch (err) {
      console.error('[camera-view] capture failed:', err);
      setCaptureState('error');
      setCaptureNote(err?.message === 'the captured frame is blank' ? 'الصورة طلعت فاضية، جرّب تاني' : 'مش قادرين ناخد الصورة');
    }
  };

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
      {/* No poster and no shadow plane. The poster is the product photo, and a photo has a
          background of its own: on his phone it showed as a pale panel holding the product
          instead of the product standing over the camera. The shadow plane is a quad too, and
          at the angles this viewer allows (it can be tipped right over) it can fill the frame
          as a solid pale sheet. Neither belongs over a live camera feed, so both are gone and
          what is left is the model itself, drawn on a transparent canvas. */}
      <model-viewer
        ref={viewerRef}
        src={src}
        alt={name}
        environment-image="neutral"
        exposure="1.05"
        shadow-intensity="0"
        camera-orbit="35deg 78deg 105%"
        min-camera-orbit="auto auto 25%"
        max-camera-orbit="auto auto 400%"
        interaction-prompt="none"
        style={{ background: 'transparent', backgroundColor: 'transparent', width: '100%', height: '100%', touchAction: 'none' }}
      />
      <div className="cam-controls">
        <button
          type="button"
          className="cam-ctl cam-ctl-word"
          aria-label="recentre"
          onClick={() => {
            // Recentre means "back to how it opened": middle of the frame, its own size and
            // its opening angle, so a free turn or a big pinch cannot leave him stuck upside
            // down and zoomed into a corner at the defense.
            pos.current = { x: 0, y: 0 };
            radius.current = 105;
            yaw.current = 35;
            pitch.current = 78;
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
      <button
        type="button"
        className="cam-capture"
        onClick={capture}
        disabled={capturing || status !== 'live'}
        aria-label="capture a photo of the view"
        title="صوّر"
      >
        <span className="cam-capture-dot" aria-hidden="true" />
      </button>
      {captureNote && (
        <p className="cam-capture-note" dir="rtl" lang="ar">
          {captureNote}
        </p>
      )}
      <div className="cam-bar">
        <span className="cam-hint" dir="rtl" lang="ar">
          اسحب بإصبع للف المنتج، وبإصبعين للتحجيم والتحريك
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
