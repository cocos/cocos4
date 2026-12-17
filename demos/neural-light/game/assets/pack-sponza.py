#!/usr/bin/env python3
"""Pack the Sponza mesh and base-color textures from the Cocos test project."""

import argparse
from array import array
import json
from os import environ
from pathlib import Path
import shutil

from pack_meshes import encode_texture, pack_primitive, unpack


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
        for node_index in model["children"]:
            node = gltf["nodes"][node_index]
            for primitive in gltf["meshes"][node["mesh"]]["primitives"]:
                attrs = primitive["attributes"]
                positions = array("f", (v * scale for v in unpack(gltf, source, attrs["POSITION"])))
                normals = unpack(gltf, source, attrs["NORMAL"])
                uvs = unpack(gltf, source, attrs["TEXCOORD_0"])
                indices = unpack(gltf, source, primitive["indices"])
                manifest["primitives"].extend(pack_primitive(stream, node["name"], primitive["material"],
                    positions, normals, uvs, indices))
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
