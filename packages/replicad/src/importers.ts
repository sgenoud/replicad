import type {
  Quantity_ColorRGBA,
  TDF_Label,
  TopLoc_Location,
} from "replicad-opencascadejs";
import { AnyShape, castAndDelete, cast } from "./shapes";
import { topologyKind, type TopologyKind } from "./shapeFunctions/topology";
import { getOC } from "./oclib";
import { localGC } from "./register";
import { MeshShape } from "./meshShapes";
import { getManifold } from "./manifoldlib";

const uniqueId = () =>
  Date.now().toString(36) + Math.random().toString(36).substring(2);

/**
 * Creates a new shapes from a STEP file (as a Blob or a File).
 *
 * @category Import
 */
export async function importSTEP(STLBlob: Blob) {
  const oc = getOC();
  const [r, gc] = localGC();

  const fileName = uniqueId();
  const bufferView = new Uint8Array(await STLBlob.arrayBuffer());
  oc.FS.writeFile(`/${fileName}`, bufferView);

  const reader = r(new oc.STEPControl_Reader());
  if (reader.ReadFile(fileName)) {
    oc.FS.unlink("/" + fileName);
    reader.TransferRoots();
    const stepShape = r(reader.OneShape());

    const shape = cast(stepShape);
    gc();
    return shape;
  } else {
    oc.FS.unlink("/" + fileName);
    gc();
    throw new Error("Failed to load STEP file");
  }
}

/** One part of an imported STEP file, in the form `exportSTEP` takes. */
export type ImportedSTEPPart = {
  shape: AnyShape;
  name?: string;
  color?: string;
  alpha?: number;
  /**
   * The faces that have another color than the part, by their `hashCode`,
   * which is the `faceId` of the shape's `mesh()`.
   */
  faceColors?: Map<number, STEPColor>;
};

export type STEPColor = { color: string; alpha: number };

const sameColor = (a?: STEPColor, b?: STEPColor): boolean =>
  a?.color === b?.color && a?.alpha === b?.alpha;

// What can give its color to faces, the largest first.
const COLORED_KINDS: (TopologyKind | undefined)[] = [
  "compound",
  "solidCompound",
  "solid",
  "shell",
  "face",
];

function toHexColor(color: Quantity_ColorRGBA): string {
  const rgb = color.GetRGB();
  // An OpenCascade color holds linear values, a hex color is sRGB.
  const channels = [rgb.Red(), rgb.Green(), rgb.Blue()].map((c) => {
    const encoded = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.round(encoded * 255)
      .toString(16)
      .padStart(2, "0");
  });
  rgb.delete();
  return `#${channels.join("")}`;
}

/**
 * Reads the parts of a STEP file (as a Blob or a File), each at its place in
 * the assembly and with the name and color the file gives it.
 *
 * A part used several times is returned once for each place. The color of a
 * placed part wins over the color of the part itself, which wins over the
 * color of the assembly it is in. A color given to a solid, a shell or a face
 * inside the part wins over all of them: it is the part's color when every
 * face has it, and is in `faceColors` otherwise. A part without a name has
 * the name of the assembly it is in.
 *
 * @category Import
 */
export async function importSTEPParts(
  STEPBlob: Blob
): Promise<ImportedSTEPPart[]> {
  const oc = getOC();
  const [r, gc] = localGC();

  const fileName = uniqueId();
  const bufferView = new Uint8Array(await STEPBlob.arrayBuffer());
  oc.FS.writeFile(`/${fileName}`, bufferView);

  const parts: ImportedSTEPPart[] = [];
  // Without this, OpenCascade calls a shape without a name "SOLID".
  oc.XCAFDoc_ShapeTool.SetAutoNaming(false);
  try {
    const reader = r(new oc.STEPCAFControl_Reader());
    reader.SetColorMode(true);
    reader.SetNameMode(true);

    const doc = r(
      new oc.TDocStd_Document(
        r(new oc.TCollection_ExtendedString("XmlOcaf", true))
      )
    );
    if (
      reader.ReadFile(fileName) !== oc.IFSelect_ReturnStatus.IFSelect_RetDone ||
      !reader.Transfer(doc, r(new oc.Message_ProgressRange()))
    ) {
      throw new Error("Failed to load STEP file");
    }

    const shapeTool = oc.XCAFDoc_ShapeTool;
    const nameId = r(oc.TDataStd_Name.GetID());

    const labelsFrom = (
      fill: (
        labels: InstanceType<typeof oc.NCollection_Sequence_TDF_Label>
      ) => void
    ): TDF_Label[] => {
      const labels = r(new oc.NCollection_Sequence_TDF_Label());
      fill(labels);
      return Array.from({ length: labels.Size() }, (_, i) =>
        r(labels.Value(i + 1))
      );
    };

    const nameOf = (label: TDF_Label): string | undefined => {
      const found = label.FindAttribute(nameId);
      if (!found.returnValue) return undefined;
      const attribute = r(found.anAttribute) as InstanceType<
        typeof oc.TDataStd_Name
      >;
      // A null replacement character keeps the name whole, as UTF-8.
      const name = r(new oc.TCollection_AsciiString(r(attribute.Get()), "\0"));
      return name.ToCString() || undefined;
    };

    const colorOf = (label: TDF_Label): STEPColor | undefined => {
      const color = r(new oc.Quantity_ColorRGBA());
      const { XCAFDoc_ColorSurf, XCAFDoc_ColorGen } = oc.XCAFDoc_ColorType;
      const found = [XCAFDoc_ColorSurf, XCAFDoc_ColorGen].some((type) =>
        oc.XCAFDoc_ColorTool.GetColor(label, type, color)
      );
      return found
        ? { color: toHexColor(color), alpha: color.Alpha() }
        : undefined;
    };

    const faceIds = (shape: AnyShape): number[] =>
      shape.faces.map((face) => {
        const id = face.hashCode;
        face.delete();
        return id;
      });

    // The colors given inside a part, by face. The smallest shape wins.
    const colorsInside = (
      part: TDF_Label,
      location: TopLoc_Location
    ): Map<number, STEPColor> => {
      const colored = labelsFrom((labels) =>
        shapeTool.GetSubShapes(part, labels)
      ).flatMap((label) => {
        const shape = r(shapeTool.GetShape(label));
        const rank = COLORED_KINDS.indexOf(topologyKind(shape));
        const color = rank < 0 ? undefined : colorOf(label);
        return color ? [{ shape, rank, color }] : [];
      });

      const byFace = new Map<number, STEPColor>();
      colored
        .sort((a, b) => a.rank - b.rank)
        .forEach(({ shape, color }) =>
          faceIds(r(castAndDelete(shape.Moved(location, false)))).forEach(
            (id) => byFace.set(id, color)
          )
        );
      return byFace;
    };

    const collect = (
      label: TDF_Label,
      parentLocation: TopLoc_Location,
      parent: { name?: string; color?: STEPColor } = {}
    ): void => {
      let part = label;
      let location = parentLocation;
      if (shapeTool.IsReference(label)) {
        part = r(new oc.TDF_Label());
        shapeTool.GetReferredShape(label, part);
        location = r(
          parentLocation.Multiplied(r(shapeTool.GetLocation(label)))
        );
      }
      const name = nameOf(part) ?? nameOf(label) ?? parent.name;
      const placedColor = colorOf(label);
      let partColor = colorOf(part);

      if (shapeTool.IsAssembly(part)) {
        const color = placedColor ?? partColor ?? parent.color;
        labelsFrom((labels) =>
          shapeTool.GetComponents(part, labels, false)
        ).forEach((component) => collect(component, location, { name, color }));
        return;
      }

      const partShape = r(shapeTool.GetShape(part));
      if (partShape.IsNull()) return;
      const shape = castAndDelete(partShape.Moved(location, false));
      const imported: ImportedSTEPPart = { shape, name };
      parts.push(imported);

      const inside = colorsInside(part, location);
      if (inside.size) {
        const [first, ...others] = faceIds(shape).map((id) => inside.get(id));
        if (first && others.every((color) => sameColor(color, first))) {
          partColor = first;
        }
        // Many programs repeat the part's color on each of its faces.
        inside.forEach((color, id) => {
          if (sameColor(color, partColor)) inside.delete(id);
        });
      }
      Object.assign(imported, placedColor ?? partColor ?? parent.color);
      if (inside.size) imported.faceColors = inside;
    };

    const documentTool = r(oc.XCAFDoc_DocumentTool.ShapeTool(r(doc.Main())));
    labelsFrom((labels) => documentTool.GetFreeShapes(labels)).forEach(
      (label) => collect(label, r(new oc.TopLoc_Location()))
    );
    return parts;
  } catch (error) {
    parts.forEach(({ shape }) => shape.delete());
    throw error;
  } finally {
    oc.FS.unlink("/" + fileName);
    gc();
  }
}

/** Creates a new shapes from a STL file (as a Blob or a File).
 *
 * This process can be relatively long depending on how much tesselation has
 * been done to your STL.
 *
 * This function tries to clean a bit the triangulation of faces, but can fail
 * in bad ways.
 *
 * @category Import
 */
export async function importSTL(STLBlob: Blob) {
  const oc = getOC();
  const [r, gc] = localGC();

  const fileName = uniqueId();
  const bufferView = new Uint8Array(await STLBlob.arrayBuffer());
  oc.FS.writeFile(`/${fileName}`, bufferView);

  const reader = r(new oc.StlAPI_Reader());
  const readShape = r(new oc.TopoDS_Shell());

  if (reader.Read(readShape, fileName)) {
    oc.FS.unlink("/" + fileName);

    const shapeUpgrader = r(
      new oc.ShapeUpgrade_UnifySameDomain(readShape, true, true, false)
    );
    shapeUpgrader.Build();
    const upgradedShape = r(shapeUpgrader.Shape());

    const solidSTL = r(new oc.BRepBuilderAPI_MakeSolid());
    solidSTL.Add(oc.TopoDS.Shell(upgradedShape));
    const asSolid = r(solidSTL.Solid());

    const shape = cast(asSolid);
    gc();
    return shape;
  } else {
    oc.FS.unlink("/" + fileName);
    gc();
    throw new Error("Failed to load STL file");
  }
}

function isBinarySTL(buffer: ArrayBuffer): boolean {
  // Binary STL: 80-byte header + 4-byte triangle count.
  // ASCII STL starts with "solid".
  if (buffer.byteLength < 84) return false;

  const view = new DataView(buffer);
  const numTriangles = view.getUint32(80, true);
  const expectedSize = 80 + 4 + numTriangles * 50;

  // If the size matches binary format, trust that over the header text
  if (buffer.byteLength === expectedSize) return true;

  // Check if it starts with "solid" (ASCII STL marker)
  const header = new Uint8Array(buffer, 0, 5);
  const text = String.fromCharCode(...header);
  return !text.startsWith("solid");
}

function parseBinarySTL(buffer: ArrayBuffer): {
  vertices: Float32Array;
  triangles: Uint32Array;
} {
  const view = new DataView(buffer);
  const numTriangles = view.getUint32(80, true);

  const vertices = new Float32Array(numTriangles * 9);
  const triangles = new Uint32Array(numTriangles * 3);

  let offset = 84;
  for (let i = 0; i < numTriangles; i++) {
    // Skip normal (3 floats = 12 bytes)
    offset += 12;

    // Read 3 vertices (9 floats)
    for (let v = 0; v < 9; v++) {
      vertices[i * 9 + v] = view.getFloat32(offset, true);
      offset += 4;
    }

    // Skip attribute byte count
    offset += 2;

    // Each triangle gets its own 3 vertex indices (no sharing)
    const base = i * 3;
    triangles[base] = base;
    triangles[base + 1] = base + 1;
    triangles[base + 2] = base + 2;
  }

  return { vertices, triangles };
}

function parseASCIISTL(text: string): {
  vertices: Float32Array;
  triangles: Uint32Array;
} {
  const vertexList: number[] = [];
  const vertexRegex =
    /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;

  let match;
  while ((match = vertexRegex.exec(text)) !== null) {
    vertexList.push(
      parseFloat(match[1]),
      parseFloat(match[2]),
      parseFloat(match[3])
    );
  }

  const numVertices = vertexList.length / 3;
  const vertices = new Float32Array(vertexList);
  const triangles = new Uint32Array(numVertices);
  for (let i = 0; i < numVertices; i++) {
    triangles[i] = i;
  }

  return { vertices, triangles };
}

/**
 * Imports an STL file (as a Blob or a File) and creates a MeshShape.
 *
 * Unlike `importSTL` which converts through OpenCascade's BRep representation,
 * this function directly creates a MeshShape from the triangle data, which is
 * faster and preserves the original mesh.
 *
 * Supports both binary and ASCII STL formats.
 *
 * @category Import
 */
export async function importSTLAsMesh(stlBlob: Blob): Promise<MeshShape> {
  const buffer = await stlBlob.arrayBuffer();

  const { vertices, triangles } = isBinarySTL(buffer)
    ? parseBinarySTL(buffer)
    : parseASCIISTL(new TextDecoder().decode(buffer));

  if (triangles.length === 0) {
    throw new Error("STL file contains no triangles");
  }

  // Build merge map so Manifold can weld shared vertices
  const numVerts = vertices.length / 3;
  const tolerance = 1e-6;
  const scale = 1 / tolerance;
  const mergeFrom: number[] = [];
  const mergeTo: number[] = [];
  const seen = new Map<string, number>();

  for (let i = 0; i < numVerts; i++) {
    const x = vertices[i * 3];
    const y = vertices[i * 3 + 1];
    const z = vertices[i * 3 + 2];
    const key = `${Math.round(x * scale)}|${Math.round(y * scale)}|${Math.round(z * scale)}`;
    const existing = seen.get(key);
    if (existing !== undefined) {
      mergeFrom.push(i);
      mergeTo.push(existing);
    } else {
      seen.set(key, i);
    }
  }

  const manifold = getManifold();
  const mesh = new manifold.Mesh({
    numProp: 3,
    vertProperties: vertices,
    triVerts: triangles,
    mergeFromVert: mergeFrom.length ? new Uint32Array(mergeFrom) : undefined,
    mergeToVert: mergeTo.length ? new Uint32Array(mergeTo) : undefined,
  });
  const manifoldShape = new manifold.Manifold(mesh);
  return new MeshShape(manifoldShape);
}
