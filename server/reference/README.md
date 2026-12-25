# Reference implementation for the parts assembler

These files are the Python prototype the JavaScript assembler in
`src/services/partsAssembler.js` was ported from. They are not used at runtime; they
exist so the port can be checked against the original, which is how it was verified:

    node scripts/parity-assembler.mjs reference/black-desk-reference-parts.json

Run the same parts document through `assemble_generic.py` and compare. The port was
accepted when both produced the same triangle count per material, the same vertex
count, the same bounding box to six decimals and the same summed normals.

- `assemble_generic.py`, `geom.py`, `glb.py`: the prototype. `glb.py` here includes the
  fix for a material that ends up with no geometry (it used to raise KeyError).
- `black-desk-reference-parts.json`: the hand-built parts list for the black desk,
  24 parts, which is the reference the port was measured against.
- `vision-parts-example.json`: a parts list a free vision model returned for the same
  photo, used as the second parity input.

Requires `numpy` and `pygltflib` to run the Python side.
