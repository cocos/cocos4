"""Shared glTF mesh packing for the two demo scene importers."""

from array import array
import shutil
import struct
from sys import byteorder


def unpack(gltf, source, index):
    accessor = gltf["accessors"][index]
    view = gltf["bufferViews"][accessor["bufferView"]]
    component = {5126: "f", 5125: "I", 5123: "H", 5121: "B"}[accessor["componentType"]]
    length = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[accessor["type"]]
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


def encode_texture(source, destination, masked=False, size=512, lossless=False):
    try:
        from PIL import Image
    except ImportError:
        output = destination.with_suffix(source.suffix)
        shutil.copyfile(source, output)
    else:
        output = destination.with_suffix(".webp")
        with Image.open(source) as image:
            image = image.convert("RGBA" if masked else "RGB")
            image.thumbnail((size, size), Image.Resampling.LANCZOS)
            image.save(output, "WEBP", quality=88, lossless=lossless, method=4)
    return output.name


def pack_primitive(stream, name, material, positions, normals, uvs, indices, *, tangents=None, split_width=4, split_origin=-16):
    def append(values):
        stream.write(b"\0" * (-stream.tell() % 4))
        offset = stream.tell()
        if byteorder != "little":
            values.byteswap()
        stream.write(values.tobytes())
        if byteorder != "little":
            values.byteswap()
        return [offset, len(values)]

    # Split long meshes spatially to allow each section to interpolate its own probes.
    x_coords = positions[::3]
    sectors = {0: indices}
    if max(x_coords) - min(x_coords) >= split_width:
        sectors = {}
        for start in range(0, len(indices), 3):
            triangle = indices[start:start + 3]
            x = sum(x_coords[vertex] for vertex in triangle) / 3
            sector = int((x - split_origin) // split_width)
            sectors.setdefault(sector, []).extend(triangle)

    for _, sector_indices in sorted(sectors.items()):
        vertex_map = {}
        pos, nrm, uv, tan = (array("f") for _ in range(4))
        index_buffer = array("I")
        for index in sector_indices:
            if index not in vertex_map:
                vertex_map[index] = len(vertex_map)
                pos.extend(positions[3 * index:3 * index + 3])
                nrm.extend(normals[3 * index:3 * index + 3])
                uv.extend(uvs[2 * index:2 * index + 2])
                if tangents is not None:
                    tan.extend(tangents[4 * index:4 * index + 4])
            index_buffer.append(vertex_map[index])

        center = [(min(pos[axis::3]) + max(pos[axis::3])) * 0.5 for axis in range(3)]
        primitive = {
            "name": name,
            "material": material,
            "center": center,
            "positions": append(pos),
            "normals": append(nrm),
            "uvs": append(uv),
            "indices": append(index_buffer),
        }
        if tangents is not None:
            primitive["tangents"] = append(tan)
        yield primitive
