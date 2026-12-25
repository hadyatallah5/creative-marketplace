# AR on Android here, and why it is not ARCore

The product page has three AR-ish paths. Only two of them are real, and which one a phone
takes is decided by the platform, not by the user.

## What happens per platform

- **iPhone.** Quick Look through `model-viewer`'s `activateAR()`, on the tap. This works and
  must not be changed. It is the path that has been demonstrated end to end.
- **Android.** The button opens the **camera view** (`client/src/components/CameraView.jsx`):
  the rear camera through `getUserMedia`, the same GLB drawn over the live feed by the
  viewer, `deviceorientation` turning the model, and a pinch to size it. No AR session, no
  Scene Viewer, no Google Play Services for AR.
- **Desktop.** The plain 3D preview. `activateAR()` is not offered.

## Why Android does not use ARCore

The phone this was built for is **not ARCore-supported**: the Play Store listing for
`com.google.ar.core` says the device is not compatible with this version. Chrome still
reports `navigator.xr` present, `isSessionSupported('immersive-ar')` true and
`canActivateAR` true, and then no session ever starts: `requestSession` never resolves and
`activateAR()` returns without an `ar-status` event. The Scene Viewer intent and the
`arvr.google.com/scene-viewer` link both fall through to a plain 3D view on the same phone.

So on Android, AR through Google's system is not a button-wiring problem and no amount of
intent work fixes it. The camera overlay is the supported path there. It was verified on
that phone: the live feed, the model over it, the Arabic bar and the close button.

## What the camera view is, and is not

It is a presentation layer, not tracking: the model is drawn over the video and turned by
the phone's orientation, so it holds still relative to the phone, not to the room. It reads
as AR in a demo and does not claim to be anchored to a surface. If the camera is refused or
missing, the overlay closes and the page says so in Arabic; the 3D preview is always still
there, so there is never a dead button.

## Rules for the next person

- Do not remove the iPhone path while touching the Android one; they share nothing but the
  model.
- Do not re-add a Scene Viewer or WebXR attempt as the Android default: on this class of
  phone it fails silently, which is worse than the camera view.
- The page is served `no-store` for every non-asset path, so a reload always gets the
  current build. Hashed assets are immutable. If a phone ever shows an old label, that is a
  stale tab, not the deployment.
