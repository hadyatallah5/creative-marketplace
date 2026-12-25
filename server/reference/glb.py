"""Write a GLB from per-material vertex buckets."""
import os
import numpy as np
from pygltflib import (GLTF2, Scene, Node, Mesh, Primitive, Attributes, Accessor,
                       BufferView, Buffer, Material, PbrMetallicRoughness, Texture,
                       Image as GImage, Sampler, TextureInfo)


def write_glb(path, buckets, mat_order, mats, tex_path):
    MI = {n: i for i, n in enumerate(mat_order)}
    blob = bytearray(); views = []; accs = []; prims = []

    def add_accessor(arr, comp_type, type_str, target, minmax=False):
        nonlocal blob
        while len(blob) % 4:
            blob += b'\x00'
        off = len(blob)
        data = arr.astype(np.float32).tobytes() if comp_type == 5126 else arr.astype(np.uint32).tobytes()
        blob += data
        views.append(BufferView(buffer=0, byteOffset=off, byteLength=len(data), target=target))
        acc = Accessor(bufferView=len(views) - 1, componentType=comp_type, count=len(arr), type=type_str)
        if minmax:
            acc.min = [float(x) for x in np.asarray(arr).min(axis=0)]
            acc.max = [float(x) for x in np.asarray(arr).max(axis=0)]
        accs.append(acc)
        return len(accs) - 1

    for name in mat_order:
        b = buckets.get(name)
        if not b or not b['F']:
            continue
        V = np.array(b['V'], dtype=np.float32); N = np.array(b['N'], dtype=np.float32)
        UV = np.array(b['UV'], dtype=np.float32); F = np.array(b['F'], dtype=np.uint32).reshape(-1)
        a_p = add_accessor(V, 5126, 'VEC3', 34962, minmax=True)
        a_n = add_accessor(N, 5126, 'VEC3', 34962)
        a_u = add_accessor(UV, 5126, 'VEC2', 34962)
        a_i = add_accessor(F, 5125, 'SCALAR', 34963)
        prims.append(Primitive(attributes=Attributes(POSITION=a_p, NORMAL=a_n, TEXCOORD_0=a_u),
                               indices=a_i, material=MI[name]))

    img_bytes = open(tex_path, 'rb').read()
    while len(blob) % 4:
        blob += b'\x00'
    img_off = len(blob); blob += img_bytes
    views.append(BufferView(buffer=0, byteOffset=img_off, byteLength=len(img_bytes)))
    img_view = len(views) - 1

    materials = []
    for m in mats:
        pbr = PbrMetallicRoughness(baseColorFactor=[float(c) for c in m['base']] + [1.0],
                                   metallicFactor=float(m['metal']),
                                   roughnessFactor=float(m['rough']))
        if m['tex']:
            pbr.baseColorTexture = TextureInfo(index=0)
        materials.append(Material(name=m['name'], pbrMetallicRoughness=pbr))

    g = GLTF2(scene=0, scenes=[Scene(nodes=[0])], nodes=[Node(mesh=0, name='desk')],
              meshes=[Mesh(primitives=prims, name='desk')], materials=materials,
              accessors=accs, bufferViews=views, buffers=[Buffer(byteLength=len(blob))],
              images=[GImage(bufferView=img_view,
                             mimeType='image/jpeg' if tex_path.lower().endswith(('.jpg', '.jpeg')) else 'image/png',
                             name=os.path.basename(tex_path))],
              samplers=[Sampler(magFilter=9729, minFilter=9987, wrapS=10497, wrapT=10497)],
              textures=[Texture(source=0, sampler=0)])
    g.set_binary_blob(bytes(blob))
    g.save_binary(path)
