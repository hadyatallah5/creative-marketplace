import { useEffect, useRef, useState } from 'react';

/**
 * The product over the live camera, without ARCore.
 *
 * Android phones that are not ARCore-supported report WebXR and canActivateAR as available
 * and then never start a session, which reads as a dead button. This path does not ask the
 * system for AR at all: it opens the rear camera in the page and draws the same GLB over the
 * video, with the phone's orientation turning the model so it feels anchored when he moves.
 * It is a presentation layer: the model, its colours and its materials are the ones already
 * proven in the viewer.
 *
 * If the camera cannot be opened, it says so and hands control back, so the page always has
 * something to show.
 */
export default function CameraView({ src, poster, name, onClose, onUnavailable }) {
  const videoRef = useRef(null);
  const viewerRef = useRef(null);
  const [status, setStatus] = useState('starting');
  const radiusRef = useRef(105);
  const orbitRef = useRef({ yaw: 35, pitch: 78 });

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

  // Orientation turns the model; the phone becomes the tripod.
  useEffect(() => {
    function onOrient(event) {
      const viewer = viewerRef.current;
      if (!viewer) return;
      const alpha = typeof event.alpha === 'number' ? event.alpha : 0;
      const beta = typeof event.beta === 'number' ? event.beta : 70;
      // alpha turns the model with the phone; beta tilts the camera down as it is raised.
      orbitRef.current.yaw = 35 + alpha;
      orbitRef.current.pitch = Math.max(45, Math.min(95, 78 - (beta - 70) * 0.4));
      viewer.setAttribute('camera-orbit', `${orbitRef.current.yaw}deg ${orbitRef.current.pitch}deg ${radiusRef.current}%`);
    }
    window.addEventListener('deviceorientation', onOrient, true);
    return () => window.removeEventListener('deviceorientation', onOrient, true);
  }, []);

  // Pinch to size it, so it can be made chair-sized on a table.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return undefined;
    let start = 0;
    let startRadius = 105;
    function distance(touches) {
      const [a, b] = touches;
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }
    function onStart(event) {
      if (event.touches.length !== 2) return;
      start = distance(event.touches);
      startRadius = radiusRef.current;
    }
    function onMove(event) {
      if (event.touches.length !== 2 || !start) return;
      const scale = start / distance(event.touches);
      radiusRef.current = Math.max(60, Math.min(220, startRadius * scale));
      viewer.setAttribute('camera-orbit', `${orbitRef.current.yaw}deg ${orbitRef.current.pitch}deg ${radiusRef.current}%`);
    }
    function onEnd() {
      start = 0;
    }
    viewer.addEventListener('touchstart', onStart, { passive: true });
    viewer.addEventListener('touchmove', onMove, { passive: true });
    viewer.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      viewer.removeEventListener('touchstart', onStart);
      viewer.removeEventListener('touchmove', onMove);
      viewer.removeEventListener('touchend', onEnd);
    };
  }, []);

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
        camera-controls
        environment-image="neutral"
        exposure="1.05"
        shadow-intensity="0.5"
        shadow-softness="0.9"
        camera-orbit={`35deg 78deg 105%`}
        style={{ background: 'transparent', width: '100%', height: '100%' }}
      />
      <div className="cam-bar">
        <span className="cam-hint" dir="rtl" lang="ar">
          حرّك الموبايل والمنتج هيفضل ثابت في مكانه
        </span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
          إغلاق
        </button>
      </div>
    </div>
  );
}
