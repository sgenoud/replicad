import { castAndDelete } from "../shapes";
import { getOC } from "../oclib";
import { localGC } from "../register";

import type { Edge, AnyShape } from "../shapes";
import type { ProjectionCamera } from "./ProjectionCamera";
import type { TopoDS_Shape } from "replicad-opencascadejs";

const getEdges = (shape: TopoDS_Shape) => {
  if (shape.IsNull()) {
    shape.delete();
    return [];
  }
  const compound = castAndDelete(shape);
  const edges = compound.edges;
  compound.delete();
  return edges;
};

export function makeProjectedEdges(
  shape: AnyShape,
  camera: ProjectionCamera,
  withHiddenLines = true
): { visible: Edge[]; hidden: Edge[] } {
  const oc = getOC();
  const [r, gc] = localGC();

  try {
    const hiddenLineRemoval = r(new oc.HLRBRep_Algo());
    hiddenLineRemoval.Add(shape.wrapped, 0);

    const projector = r(new oc.HLRAlgo_Projector(camera.wrapped));
    hiddenLineRemoval.Projector(projector);

    hiddenLineRemoval.Update();
    hiddenLineRemoval.Hide();

    const hlrShapes = r(new oc.HLRBRep_HLRToShape(hiddenLineRemoval));

    const visible = [
      ...getEdges(hlrShapes.VCompound()),
      ...getEdges(hlrShapes.Rg1LineVCompound()),
      ...getEdges(hlrShapes.OutLineVCompound()),
    ];

    visible.forEach((e) => oc.BRepLib.BuildCurves3d(e.wrapped));

    const hidden = withHiddenLines
      ? [
          ...getEdges(hlrShapes.HCompound()),
          ...getEdges(hlrShapes.Rg1LineHCompound()),
          ...getEdges(hlrShapes.OutLineHCompound()),
        ]
      : [];

    hidden.forEach((e) => oc.BRepLib.BuildCurves3d(e.wrapped));

    return { visible, hidden };
  } finally {
    gc();
  }
}
