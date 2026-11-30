#!/usr/bin/env python3
"""Pack the Sponza mesh and base-color textures from the Cocos test project."""

import argparse
from array import array
import json
from os import environ
from pathlib import Path
import shutil
import struct
from sys import byteorder


def unpack(gltf, source, index):
    accessor = gltf["accessors"][index]
    view = gltf["bufferViews"][accessor["bufferView"]]
    component = {5126: "f", 5125: "I", 5123: "H"}[accessor["componentType"]]
    length = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[accessor["type"]]
    layout = struct.Struct("<" + component * length)
    stride = view.get("byteStride", layout.size)
    start = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
    result = array(component)
    if stride == layout.size:
        result.frombytes(source[start:start + layout.size * accessor["count"]])
        if byteorder != "little":
            result.byteswap()
    else:
        for vertex in range(accessor["count"]):
            result.extend(layout.unpack_from(source, start + stride * vertex))
    return result


def encode_texture(source, destination, masked):
    # Pillow handles resizing and compression. The source images can also be
    # copied untouched when the optional resize dependency is unavailable.
    try:
        from PIL import Image
    except ImportError:
        output = destination.with_suffix(source.suffix)
        shutil.copyfile(source, output)
    else:
        output = destination.with_suffix(".webp")
        with Image.open(source) as image:
            image = image.convert("RGBA" if masked else "RGB")
            image.thumbnail((512, 512), Image.Resampling.LANCZOS)
            image.save(output, "WEBP", quality=88, method=4)
    return output.name


def x_sectors(positions, indices):
    # Broad components such as the floor are split spatially so their probe
    # contribution can vary along the central aisle.
    if max(positions[::3]) - min(positions[::3]) < 4:
        return [indices]
    sectors = {}
    for start in range(0, len(indices), 3):
        tri = indices[start:start + 3]
        x = sum(positions[3 * vertex] for vertex in tri) / 3
        sector = int((x + 16) // 4)
        sectors.setdefault(sector, []).extend(tri)
    return [sectors[key] for key in sorted(sectors)]


def pack(source_dir, output_dir):
    gltf = json.loads((source_dir / "scene.gltf").read_text())
    source = (source_dir / gltf["buffers"][0]["uri"]).read_bytes()
    # The two ancestor rotations in this specific asset cancel. The direct
    # parent supplies a uniform 0.008 scale and the mesh nodes are untransformed.
    model = gltf["nodes"][3]
    scale = model["matrix"][0]
    if abs(scale - 0.008) > 1e-6 or any(
        any(key in gltf["nodes"][node] for key in ["matrix", "translation", "rotation", "scale"])
        for node in model["children"]
    ):
        raise ValueError("Unexpected Sponza transform. Use scene.gltf from Cocos test-projects.")

    output_dir.mkdir(parents=True, exist_ok=True)
    manifest = {"version": 1, "materials": [], "primitives": []}
    for number, material in enumerate(gltf["materials"]):
        base = material["pbrMetallicRoughness"]
        texture = None
        if "baseColorTexture" in base:
            source_index = gltf["textures"][base["baseColorTexture"]["index"]]["source"]
            path = source_dir / gltf["images"][source_index]["uri"]
            texture = encode_texture(path, output_dir / f"albedo-{number}", material.get("alphaMode") == "MASK")
        manifest["materials"].append({
            "name": material.get("name", f"material-{number}"),
            "baseColor": base.get("baseColorFactor", [1, 1, 1, 1]),
            "texture": texture,
            "masked": material.get("alphaMode") == "MASK",
            "doubleSided": material.get("doubleSided", False),
            "cutoff": material.get("alphaCutoff", 0.5),
        })

    with (output_dir / "geometry.bin").open("wb") as stream:
        def append(values):
            stream.write(b"\0" * (-stream.tell() % 4))
            offset = stream.tell()
            if byteorder != "little":
                values.byteswap()
            stream.write(values.tobytes())
            return [offset, len(values)]

        for node_index in model["children"]:
            node = gltf["nodes"][node_index]
            for primitive in gltf["meshes"][node["mesh"]]["primitives"]:
                attrs = primitive["attributes"]
                positions = array("f", (v * scale for v in unpack(gltf, source, attrs["POSITION"])))
                normals = unpack(gltf, source, attrs["NORMAL"])
                uvs = unpack(gltf, source, attrs["TEXCOORD_0"])
                indices = unpack(gltf, source, primitive["indices"])
                for sector in x_sectors(positions, indices):
                    vertex_map = {}
                    pos, nrm, uv = array("f"), array("f"), array("f")
                    index_buffer = array("I")
                    for index in sector:
                        if index not in vertex_map:
                            vertex_map[index] = len(vertex_map)
                            pos.extend(positions[3 * index:3 * index + 3])
                            nrm.extend(normals[3 * index:3 * index + 3])
                            uv.extend(uvs[2 * index:2 * index + 2])
                        index_buffer.append(vertex_map[index])
                    center = [(min(pos[axis::3]) + max(pos[axis::3])) * 0.5 for axis in range(3)]
                    manifest["primitives"].append({
                        "name": node["name"],
                        "material": primitive["material"],
                        "center": center,
                        "positions": append(pos),
                        "normals": append(nrm),
                        "uvs": append(uv),
                        "indices": append(index_buffer),
                    })
    (output_dir / "scene.json").write_text(json.dumps(manifest, separators=(",", ":")))
    shutil.copyfile(source_dir / "license.txt", output_dir / "license.txt")
    size = sum(path.stat().st_size for path in output_dir.iterdir() if path.is_file())
    print(f"Packed {len(manifest['primitives'])} Sponza mesh parts, {size / 1024**2:.1f} MiB")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, default=Path(environ.get(
        "SPONZA_ASSET_DIR", str(Path.home() / "cocos-test-projects/assets/resources/light-probe"))))
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "generated")
    args = parser.parse_args()
    pack(args.assets, args.output)
