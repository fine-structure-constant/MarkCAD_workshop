"""Generate the browser preview from a STEP file using FreeCAD's bundled Python."""

import argparse
import hashlib
import json
from pathlib import Path

import FreeCAD
import Part


def export_mesh(step, target, deflection):
    shape = Part.read(str(step))
    if shape.isNull() or not shape.Faces:
        raise ValueError(f"No faces in {step.name}")
    box = shape.BoundBox
    triangles = []
    for face in shape.Faces:
        vertices, faces = face.tessellate(deflection)
        for a, b, c in faces:
            points = vertices[a], vertices[b], vertices[c]
            normal = (points[1] - points[0]).cross(points[2] - points[0])
            if normal.Length < 1e-12:
                continue
            normal.normalize()
            for point in points:
                triangles.extend(round(value, 5) for value in (*point, *normal))
    edges = []
    for edge in shape.Edges:
        points = edge.discretize(Deflection=deflection)
        for start, end in zip(points, points[1:]):
            edges.extend(round(value, 5) for value in (*start, *end))
    if not triangles:
        raise ValueError(f"No tessellated faces in {step.name}")
    mesh = {
        "format": "markcad-step-mesh",
        "version": 1,
        "stepSha256": hashlib.sha256(step.read_bytes()).hexdigest(),
        "deflectionMm": deflection,
        "freecad": ".".join(FreeCAD.Version()[:3]),
        "center": list(box.Center),
        "radius": box.DiagonalLength / 2,
        "triangles": triangles,
        "edges": edges,
    }
    target.write_text(json.dumps(mesh, separators=(",", ":")), encoding="utf-8")
    print(f"{target.name}: {len(triangles) // 18} triangles")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--deflection-mm", type=float, default=0.035)
    args = parser.parse_args()
    if not 0 < args.deflection_mm <= 1:
        parser.error("--deflection-mm must be within (0, 1]")
    export_mesh(args.step, args.output, args.deflection_mm)
