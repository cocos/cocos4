#!/usr/bin/env python3
"""Pack the Corridor environment from the Cocos reflection-probe2 test scene."""

import argparse
from array import array
import json
from math import hypot
from os import environ
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from pack_meshes import encode_texture, pack_primitive, unpack


def xyz(values):
    return [values[key] for key in "xyz"]


def rotate(vector, rotation):
    x, y, z = vector
    qx, qy, qz, qw = rotation
    tx = 2 * (qy * z - qz * y)
    ty = 2 * (qz * x - qx * z)
    tz = 2 * (qx * y - qy * x)
    return (
        x + qw * tx + qy * tz - qz * ty,
        y + qw * ty + qz * tx - qx * tz,
        z + qw * tz + qx * ty - qy * tx,
    )


def transform(values, scale, rotation, translation, normal=False):
    if normal:
        scale = [1 / factor for factor in scale]
    result = array("f")
    for offset in range(0, len(values), 3):
        rotated = rotate([values[offset + axis] * scale[axis] for axis in range(3)], rotation)
        if normal:
            length = hypot(*rotated) or 1
            result.extend(v / length for v in rotated)
        else:
            result.extend(v + t for v, t in zip(rotated, translation))
    return result


def make_tangents(positions, normals, uvs, indices):
    # The converter emits UVs and vertex normals for this FBX. Generate the
    # tangent frame expected by the imported material's normal map.
    tangents = array("f", [0]) * len(positions)
    bitangents = array("f", [0]) * len(positions)
    for start in range(0, len(indices), 3):
        a, b, c = indices[start:start + 3]
        du1, dv1 = (uvs[2 * b + i] - uvs[2 * a + i] for i in range(2))
        du2, dv2 = (uvs[2 * c + i] - uvs[2 * a + i] for i in range(2))
        determinant = du1 * dv2 - du2 * dv1
        if abs(determinant) < 1e-10:
            continue
        for axis in range(3):
            e1 = positions[3 * b + axis] - positions[3 * a + axis]
            e2 = positions[3 * c + axis] - positions[3 * a + axis]
            tangent = (e1 * dv2 - e2 * dv1) / determinant
            bitangent = (e2 * du1 - e1 * du2) / determinant
            for index in (a, b, c):
                tangents[3 * index + axis] += tangent
                bitangents[3 * index + axis] += bitangent

    result = array("f")
    for offset in range(0, len(positions), 3):
        nx, ny, nz = normals[offset:offset + 3]
        x, y, z = tangents[offset:offset + 3]
        projection = nx * x + ny * y + nz * z
        x, y, z = x - nx * projection, y - ny * projection, z - nz * projection
        if hypot(x, y, z) < 1e-8:
            x, y, z = (0, nz, -ny) if abs(nx) > 0.9 else (-nz, 0, nx)
        length = hypot(x, y, z) or 1
        bx, by, bz = bitangents[offset:offset + 3]
        handedness = bx * (ny * z - nz * y) + by * (nz * x - nx * z) + bz * (nx * y - ny * x)
        result.extend((x / length, y / length, z / length, -1 if handedness < 0 else 1))
    return result


def source_preset(source_dir, meta):
    scene_path = source_dir.parent / "reflection-probe2.scene"
    scene = json.loads(scene_path.read_text())
    prefab_uuid, = meta["userData"]["assetFinder"]["scenes"]
    prefab = next(entry for entry in scene if entry.get("asset", {}).get("__uuid__") == prefab_uuid)
    target_id = prefab["fileId"]
    instance = scene[prefab["instance"]["__id__"]]
    properties = {}
    for ref in instance["propertyOverrides"]:
        override = scene[ref["__id__"]]
        if scene[override["targetInfo"]["__id__"]]["localID"] == [target_id]:
            properties[override["propertyPath"][0]] = override["value"]
    camera = next(entry for entry in scene if entry.get("__type__") == "cc.Node" and entry.get("_name") == "Main Camera")
    camera_rotation = camera["_lrot"]
    return properties, {
        "position": xyz(camera["_lpos"]),
        "direction": rotate((0, 0, -1), [*xyz(camera_rotation), camera_rotation["w"]]),
    }


def source_materials(source_dir, meta, output):
    textures = {}
    for texture_meta in (source_dir / "textures").glob("*.png.meta"):
        for item in json.loads(texture_meta.read_text())["subMetas"].values():
            if item["importer"] == "texture":
                textures[item["uuid"]] = texture_meta.with_suffix("")
    materials = []
    props_by_uuid = meta["userData"]["materials"]
    for index, uuid in enumerate(meta["userData"]["assetFinder"]["materials"]):
        props = props_by_uuid[uuid]["_props"][0]
        config = {
            "srgbColor": [props["mainColor"][key] / 255 for key in "rgba"],
            "roughness": props["roughness"],
            "metallic": props["metallic"],
            "emissiveScale": xyz(props["emissiveScale"]),
            "specular": 0.5,
        }
        for name in ("mainTexture", "normalMap", "metallicRoughnessMap", "emissiveMap"):
            path = textures[props[name]["__uuid__"]]
            config[name] = encode_texture(path, output / f"material-{index}-{name}", size=1024, lossless=name != "mainTexture")
        materials.append(config)
    return materials


def pack(source_dir, output, converter):
    source_fbx = source_dir / "Corridor_FOR_Sf.fbx"
    meta = json.loads(source_fbx.with_suffix(".fbx.meta").read_text())
    scene_transform, camera = source_preset(source_dir, meta)
    parent_rotation = scene_transform["_lrot"]
    parent_transform = (xyz(scene_transform["_lscale"]), [*xyz(parent_rotation), parent_rotation["w"]], xyz(scene_transform["_lpos"]))
    output.mkdir(parents=True, exist_ok=True)
    manifest = {
        "version": 1,
        "camera": camera,
        "materials": source_materials(source_dir, meta, output),
        "primitives": [],
    }
    with TemporaryDirectory(prefix="cocos-neural-corridor-") as temporary:
        gltf_path = Path(temporary) / "corridor.gltf"
        subprocess.run([converter, str(source_fbx), "--out", str(gltf_path), "--no-texture-resolution"], check=True)
        gltf = json.loads(gltf_path.read_text())
        source = (gltf_path.parent / gltf["buffers"][0]["uri"]).read_bytes()
        with (output / "geometry.bin").open("wb") as stream:
            for node in gltf["nodes"]:
                if "mesh" not in node:
                    continue
                local_transform = (node.get("scale", [1, 1, 1]), node.get("rotation", [0, 0, 0, 1]), node.get("translation", [0, 0, 0]))
                for primitive in gltf["meshes"][node["mesh"]]["primitives"]:
                    attrs = primitive["attributes"]
                    pos = transform(unpack(gltf, source, attrs["POSITION"]), *local_transform)
                    nrm = transform(unpack(gltf, source, attrs["NORMAL"]), *local_transform, normal=True)
                    pos = transform(pos, *parent_transform)
                    nrm = transform(nrm, *parent_transform, normal=True)
                    uv = unpack(gltf, source, attrs["TEXCOORD_0"])
                    indices = unpack(gltf, source, primitive["indices"])
                    tangents = make_tangents(pos, nrm, uv, indices)
                    manifest["primitives"].extend(pack_primitive(stream, node["name"], primitive["material"],
                        pos, nrm, uv, indices, tangents=tangents, split_width=7, split_origin=-12))
    (output / "scene.json").write_text(json.dumps(manifest, separators=(",", ":")))
    triangles = sum(part["indices"][1] // 3 for part in manifest["primitives"])
    size = sum(path.stat().st_size for path in output.iterdir() if path.is_file())
    print(f"Packed {len(manifest['primitives'])} Corridor mesh parts ({triangles:,} triangles), {size / 1024**2:.1f} MiB")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, default=Path(environ.get("CORRIDOR_ASSET_DIR", str(
        Path.home() / "cocos-test-projects/assets/cases/reflection-probe/Corridor"))))
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "generated/corridor")
    converter_path = ("/Applications/Cocos/Creator/3.8.6/CocosCreator.app/Contents/Resources/app.asar.unpacked/"
        "node_modules/@cocos/fbx-gltf-conv/bin/darwin/FBX-glTF-conv")
    parser.add_argument("--fbx-converter", default=environ.get("COCOS_FBX_CONVERTER", converter_path))
    args = parser.parse_args()
    pack(args.assets, args.output, args.fbx_converter)
