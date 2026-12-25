# Photo to 3D: where this stands

A note for whoever picks this up next, so the evening of 25 December 2026 does not get
re-treaded. It records what was proven, what was disproven, and the one step that comes next.

## The pipeline as it runs today

1. A seller uploads a photo of a real product. It is a phone screenshot of a shopping app
   more often than not: black chrome, a thumbnail strip, a light product panel.
2. `photoPrep.service.js` finds the product panel (`photoObjectBounds`) and, with
   `MODEL_CUTOUT` on, crops to it and flattens the background to white.
3. A vision model returns the product as a list of axis-aligned boxes with a colour and a
   finish word per part (`manualParts.service.js`, `partsAssembler`).
4. The boxes are assembled into a GLB, Draco-compressed, stored in GridFS under a
   content-hashed name (`saveModelVersioned`), and served at `/uploads/<productId>-<hash>.glb`.
5. The client shows it in `model-viewer` from a three-quarter orbit with a contact shadow.

## Proven, with the evidence

- **Crop and background flatten work.** On the chair screenshot: `cropped to 430x965 from
  714x965 in 478ms; background flattened to white in 495ms (kept 31%, border 100%, rss
  88->96MB)`.
- **The parts path builds a recognisable model.** 23 boxes from the vision JSON, 2,660
  triangles, and the chair reads as a chair from the front.
- **`needs_parts` is the right answer for a product the automatic path cannot model.** One
  25 second round, then the product is marked `needs_parts` and the seller is offered the
  parts route instead of waiting.
- **Vertex colours render; this service's textures do not.** A single 40x40 panel with the
  photo as `baseColorTexture` renders flat grey. The same panel with the photo in `COLOR_0`
  vertex colours renders the photo. Same geometry, same viewer, only the route differs.
- **Versioned filenames fix the stale model.** A model replaced at a fixed URL kept being
  served from cache on a phone; a content-hashed name gives every build its own URL.
- **The triangle budget can be enforced.** `buildPhotoMesh` grows its grid cell until the
  model fits, and it never fails a build over the budget: the coarsest mesh is still a model.

## Disproven, and why

- **Textures from this service never become a material map in `model-viewer`.** Not a PNG
  versus JPEG problem (both were tried; the PNG build rendered nothing at all), and no
  three.js warning is logged. The texture is written correctly and is in the GLB. Treat any
  plan that depends on a texture as dead until someone re-proves it on the current viewer.
- **Draco compression breaks a textured GLB in the viewer.** The texture stops rendering.
  Projected models must be served uncompressed.
- **Relief panels cut from a shared photo look worse than plain boxes.** The idea: give the
  backrest, headrest and lumbar pad the photo's outline and real thickness, keep the base and
  legs as boxes. It was built (`photoMesh.service.js`, `isSoftPanel`, the relief branch) and
  it tears. There is one photo for the whole product, so a panel's region of that photo also
  contains the armrests, the headrest stem and the gaps between them; scanning that region
  for an outline gives the panel the other parts' shapes as notches. Two rounds of mask work
  (flood fill from the photo's corners against the corner colour, then filling each grid row
  between its first and last product pixel) fixed the tone-matching holes but not the
  inherited intrusions. That is the shared-photo problem, not a threshold problem.
- **"Stuck from a deploy" was a wrong diagnosis.** The real cause was pool refusals plus a
  duplicate job. Read the log before believing a confident story.

## The next step, and why it is next

**Give the soft parts their own shape in the parts schema.** The vision step should return a
panel as an outline or a mask of its own pixels, not as a box the renderer has to guess at.
With a per-part mask, the relief code already in `photoMesh.service.js` produces the right
silhouette: the outline comes from that panel's pixels, so nothing else leaks in.

It is next because it is the only fix that addresses the actual cause found tonight, and
because it is a schema and prompt change: it needs re-testing on all nine listings, not one.
Do it deliberately, with the seller's products in front of you, and keep it behind
`MODEL_PHOTO_PROJECT` until a render beats the plain coloured model.

## How to test a change here without touching a real product

1. `node scripts/photo-mesh-selftest.mjs` covers the mesh: colour attribute present, flat
   faces present, no texture, budget respected. `scripts/build-photo-mesh.mjs` builds one
   from a parts JSON and a photo, for eyeballing.
2. Create a hidden product with the seller token and the same photo, then
   `PATCH /api/products/<id>/model` with `-F "model=@file.glb;type=model/gltf-binary"`.
   That path is how a hand-built model is tested without touching a real listing.
3. Open `/products/<id>?ar=1` at a phone viewport (390x844) and screenshot the three-quarter
   angle. Delete the hidden product afterwards.
4. Deploying the API is manual: Render auto-deploy is off, so a push needs Dashboard,
   Manual Deploy, Deploy latest commit, then about ninety seconds.

## Environment notes that cost time tonight

- Render's masked value fields keep the old value if a form is submitted half-edited.
- A `$` in a commit message is expanded by the shell. Write the message to a file and use
  `git commit -F`.
- `MODEL_PHOTO_PROJECT` is not set in production. The code reads it as `off` when absent,
  so the photo mesh is inert: every product builds with the plain parts path.

## 26 December 2026: the generator changed to TRELLIS.2

The reconstruction model is now TRELLIS.2, called through the community Space
`suvadityamuk/trellis2-cuda`, and InstantMesh is the fallback behind it.

- **Why.** On the site's own two hard photos, TRELLIS.2 reconstructs what the photo shows:
  the desk with an open side, a drawer front, the wood top and the books on it; the chair
  with its headrest, mesh back, arms, gas lift and five-star base with casters. InstantMesh
  gave a melted slab for the desk and failed the chair outright. One run: 11.5-11.7s, a
  5.3MB GLB, 145k faces, a 1024 texture.
- **How it is called.** `/cuda_only` with `(image, seed, randomize, faces, texture)`,
  `faces=150000`, `texture="1024"`, the GLB at output index 1. Same `@gradio/client`
  pattern as InstantMesh.
- **What it is fed.** The cut-out, not the raw photo. TRELLIS.2 reconstructs whatever the
  image contains, so a photo with a floor in it comes back with the floor modelled.
  `removeBackground` produces the cut-out for this path even when `MODEL_CUTOUT` is off.
- **The chain.** `MODEL_PROVIDER` (default `trellis2`) then `MODEL_PROVIDER_FALLBACKS`
  (default `instantmesh`), then the parts builder. One product takes one slot from the daily
  ledger whatever happens inside the chain, so a flaky Space cannot spend the day. TRIES:
  TRELLIS.2 two attempts (12s each), InstantMesh three (60s each).
- **WebP.** TRELLIS.2 writes its texture as WebP behind `EXT_texture_webp`. Chrome decodes
  that; phone AR viewers may not, and draw a plain white model. `glbWebp.service.js`
  re-encodes every WebP image to JPEG (PNG when there is alpha) and drops the extension
  before anything else touches the file.
- **Verified without spending a run.** A GLB carrying a WebP texture, both with and without
  the extension, comes out with no WebP left, the same triangle count, the same material
  count, and a JPEG texture of the same dimensions; a GLB with nothing to do is returned
  byte-identical. Through the rest of the chain (transcode, Draco, store) the model renders
  in the product page's viewer identically to the PNG-textured control.
- **Still unverified.** A live TRELLIS.2 run from this deployment: the free account's GPU
  allowance for the night was spent on the runs that produced the two reference models.
