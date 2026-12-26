import { Geom2dAdaptor_Curve, GeomAbs_Shape } from "replicad-opencascadejs";
import { findCurveType } from "../definitionMaps";
import { getOC } from "../oclib";
import { localGC } from "../register";
import { Curve2D } from "./Curve2D";
import { samePoint } from "./vectorOperations";

export const approximateAsBSpline = (
  adaptor: Geom2dAdaptor_Curve,
  tolerance = 1e-4,
  continuity: "C0" | "C1" | "C2" | "C3" = "C0",
  maxSegments = 200
): Curve2D => {
  const oc = getOC();
  const [r, gc] = localGC();

  try {
    const continuities: Record<string, GeomAbs_Shape> = {
      C0: oc.GeomAbs_Shape.GeomAbs_C0 as GeomAbs_Shape,
      C1: oc.GeomAbs_Shape.GeomAbs_C1 as GeomAbs_Shape,
      C2: oc.GeomAbs_Shape.GeomAbs_C2 as GeomAbs_Shape,
      C3: oc.GeomAbs_Shape.GeomAbs_C3 as GeomAbs_Shape,
    };

    const convert = r(
      new oc.Geom2dConvert_ApproxCurve(
        r(adaptor.ShallowCopy()),
        tolerance,
        continuities[continuity],
        maxSegments,
        3
      )
    );

    return new Curve2D(convert.Curve());
  } finally {
    gc();
  }
};

export const BSplineToBezier = (adaptor: Geom2dAdaptor_Curve): Curve2D[] => {
  if (findCurveType(adaptor.GetType()) !== "BSPLINE_CURVE")
    throw new Error("You can only convert a Bspline");

  const handle = adaptor.BSpline();
  const firstParameter = adaptor.FirstParameter();
  const lastParameter = adaptor.LastParameter();

  const oc = getOC();
  const convert = new oc.Geom2dConvert_BSplineCurveToBezierCurve(
    handle,
    firstParameter,
    lastParameter,
    1e-9
  );

  function* bezierCurves(): Generator<Curve2D> {
    const nArcs = convert.NbArcs();
    if (!nArcs) return;

    for (let i = 1; i <= nArcs; i++) {
      const arc = convert.Arc(i);
      yield new Curve2D(arc);
    }
  }

  const curves = Array.from(bezierCurves());
  convert.delete();
  return curves;
};

export interface ApproximationOptions {
  tolerance?: number;
  continuity?: "C0" | "C1" | "C2" | "C3";
  maxSegments?: number;
}

export function approximateAsSvgCompatibleCurve(
  curves: Curve2D[],
  options: ApproximationOptions = {
    tolerance: 1e-4,
    continuity: "C0",
    maxSegments: 300,
  }
): Curve2D[] {
  const [r, gc] = localGC();

  try {
    return curves.flatMap((curve) => {
      const adaptor = r(curve.adaptor());
      const curveType = findCurveType(adaptor.GetType());
      const midpointParameter =
        0.5 * (curve.firstParameter + curve.lastParameter);

      if (
        curveType === "ELLIPSE" ||
        (curveType === "CIRCLE" && samePoint(curve.firstPoint, curve.lastPoint))
      ) {
        return curve.splitAt([midpointParameter]);
      }

      if (["LINE", "ELLIPSE", "CIRCLE"].includes(curveType)) {
        return curve;
      }

      if (curveType === "BEZIER_CURVE") {
        const b = r(adaptor.Bezier());
        const deg = b.Degree();

        if (!b.IsRational() && [1, 2, 3].includes(deg)) {
          return curve;
        }
      }

      if (curveType === "BSPLINE_CURVE") {
        const bspline = r(adaptor.BSpline());

        if (!bspline.IsRational()) {
          const c = BSplineToBezier(adaptor);
          return approximateAsSvgCompatibleCurve(c, options);
        }
      }

      const bspline = r(
        approximateAsBSpline(
          adaptor,
          options.tolerance,
          options.continuity,
          options.maxSegments
        )
      );
      return approximateAsSvgCompatibleCurve(
        BSplineToBezier(r(bspline.adaptor())),
        options
      );
    });
  } finally {
    gc();
  }
}
