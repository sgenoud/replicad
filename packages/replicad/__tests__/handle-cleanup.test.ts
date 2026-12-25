import { afterEach, expect, test } from "vitest";
import type { TopoDS_Shape } from "replicad-opencascadejs";
import {
  deserializeShape,
  draw,
  drawFaceOutline,
  drawPointsInterpolation,
  drawProjection,
  drawRectangle,
  drawSingleCircle,
  drawSingleEllipse,
  exportSTEP,
  Face,
  getOC,
  makeBezierCurve,
  makeCompound,
  makeCylinder,
  makeEllipsoid,
  makeLine,
  makeThreePointArc,
  makeSolid,
  measureDistanceBetween,
  measureShapeVolumeProperties,
  Plane,
  Solid,
  Vector,
  weldShellsAndFaces,
} from "../src/index";

// The bindings free a plain OpenCascade object only when it is deleted. A
// handle that is dropped stays in memory for the life of the page, and a
// shape handle keeps its whole shape with it. These tests check that replicad
// deletes the handles it makes along the way, without waiting for the garbage
// collector.

const restores: (() => void)[] = [];
afterEach(() => {
  restores.splice(0).forEach((restore) => restore());
});

type Handle = { isDeleted(): boolean };

// The bindings resolve overloads through the function found under the
// method's or class's name, so a stand-in carries the original's properties
// (and, for a class, its prototype).

/** Records every object a binding class's method returns. */
const trackMethod = (className: string, method: string): Handle[] => {
  const proto = (getOC() as any)[className].prototype;
  const original = proto[method];
  const made: Handle[] = [];
  proto[method] = Object.assign(function (this: unknown, ...args: unknown[]) {
    const result = original.apply(this, args);
    made.push(result);
    return result;
  }, original);
  restores.push(() => (proto[method] = original));
  return made;
};

/** Records every object built with a binding class's constructor. */
const trackConstructor = (className: string): Handle[] => {
  const oc = getOC() as any;
  const Original = oc[className];
  const made: Handle[] = [];
  const standIn = Object.assign(function (...args: unknown[]) {
    const object = new Original(...args);
    made.push(object);
    return object;
  }, Original);
  standIn.prototype = Original.prototype;
  oc[className] = standIn;
  restores.push(() => (oc[className] = Original));
  return made;
};

const rawBox = (): Solid => {
  const oc = getOC();
  const maker = new oc.BRepPrimAPI_MakeBox(10, 20, 30);
  const shape = maker.Shape();
  maker.delete();
  const solid = new Solid(oc.TopoDS.Solid(shape));
  shape.delete();
  return solid;
};

/**
 * The surface of a shape's first face. The face holds a reference to it, so
 * once nothing holds the face any more the returned handle's is the only one.
 */
const firstFaceSurface = (shape: TopoDS_Shape) => {
  const oc = getOC();
  const explorer = new oc.TopExp_Explorer(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_FACE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE
  );
  const current = explorer.Current();
  const face = oc.TopoDS.Face(current);
  const location = new oc.TopLoc_Location();
  const surface = oc.BRep_Tool.Surface(face, location);
  location.delete();
  face.delete();
  current.delete();
  explorer.delete();
  return surface;
};

test.each([
  ["a translation", () => rawBox().translate([5, 0, 0])],
  ["a rotation", () => rawBox().rotate(30)],
  [
    "a fusion",
    () => {
      const a = rawBox();
      const b = rawBox().translate([5, 5, 5]);
      const fused = a.fuse(b);
      a.delete();
      b.delete();
      return fused;
    },
  ],
  [
    "a fillet",
    () => {
      const box = rawBox();
      const filleted = box.fillet(1);
      box.delete();
      return filleted;
    },
  ],
  [
    "a deserialized shape",
    () => {
      const box = rawBox();
      const text = box.serialize();
      box.delete();
      return deserializeShape(text);
    },
  ],
  [
    "a compound",
    () => makeCompound([rawBox(), rawBox().translate([20, 0, 0])]),
  ],
])("%s is freed with the shape that wraps it", (_, make) => {
  const shape = make();
  const surface = firstFaceSurface(shape.wrapped);
  shape.delete();
  expect(surface.GetRefCount()).toBe(1);
  surface.delete();
});

test("reading faces and edges does not keep the shape", () => {
  const box = rawBox();
  const surface = firstFaceSurface(box.wrapped);
  box.faces.forEach((face) => face.delete());
  box.edges.forEach((edge) => edge.delete());
  box.delete();
  expect(surface.GetRefCount()).toBe(1);
  surface.delete();
});

test("vectors delete the coordinates and results they read", () => {
  const tracked = [
    trackMethod("gp_Vec", "XYZ"),
    trackMethod("gp_Pnt", "XYZ"),
    trackMethod("gp_Dir", "XYZ"),
    ...["Crossed", "Subtracted", "Added", "Multiplied", "Normalized"].map(
      (method) => trackMethod("gp_Vec", method)
    ),
  ];

  const oc = getOC();
  const v = new Vector([1, 2, 3]);
  const w = new Vector([3, 2, 1]);
  v.toDir().delete();
  v.toPnt().delete();
  new Vector(v).delete();
  const pnt = new oc.gp_Pnt(1, 2, 3);
  new Vector(pnt).delete();
  pnt.delete();
  v.cross(w).delete();
  v.sub(w).delete();
  v.add(w).delete();
  v.multiply(2).delete();
  v.normalized().delete();
  v.delete();
  w.delete();

  const made = tracked.flat();
  expect(made.length).toBeGreaterThan(0);
  expect(made.filter((handle) => !handle.isDeleted())).toHaveLength(0);
});

test("a plane frees the axes and transformations it builds", () => {
  const tracked = [trackConstructor("gp_Ax3"), trackConstructor("gp_Trsf")];

  new Plane([1, 2, 3]).delete();
  new Plane([1, 2, 3], [1, 0, 0], [0, 0, 1]).delete();

  const made = tracked.flat();
  expect(made.length).toBeGreaterThan(0);
  expect(made.filter((handle) => !handle.isDeleted())).toHaveLength(0);
});

test("2D transformations delete the transformation they build", () => {
  const transforms = trackConstructor("gp_Trsf2d");

  drawRectangle(10, 20)
    .translate(5, 0)
    .rotate(30)
    .scale(2)
    .mirror([1, 0])
    .mirror([1, 0], [0, 0], "plane");

  expect(transforms.length).toBeGreaterThan(0);
  expect(transforms.filter((t) => !t.isDeleted())).toHaveLength(0);
});

test("edge builders are deleted once the edge is taken", () => {
  const builders = trackConstructor("BRepBuilderAPI_MakeEdge");

  drawRectangle(10, 20).sketchOnPlane().delete();
  makeLine([0, 0, 0], [1, 1, 1]).delete();
  makeThreePointArc([0, 0, 0], [1, 1, 0], [2, 0, 0]).delete();
  makeBezierCurve([
    [0, 0, 0],
    [1, 2, 0],
    [2, 0, 0],
  ]).delete();

  expect(builders.length).toBeGreaterThan(0);
  expect(builders.filter((builder) => !builder.isDeleted())).toHaveLength(0);
});

test("projecting a point on a face frees the projection", () => {
  const ellipsoid = makeEllipsoid(20, 6, 6);
  const [face] = ellipsoid.faces;
  const point = face.pointOnSurface(0.4, 0.4);

  const projections = trackConstructor("GeomAPI_ProjectPointOnSurf");
  const tracked = [
    projections,
    trackConstructor("BRepGProp_Face"),
    trackConstructor("gp_Pnt"),
    trackConstructor("gp_Vec"),
  ];

  face.uvCoordinates(point);
  face.normalAt(point).delete();
  face.normalAt().delete();

  expect(projections).toHaveLength(2);
  expect(tracked.flat().filter((handle) => !handle.isDeleted())).toHaveLength(
    0
  );

  point.delete();
  face.delete();
  ellipsoid.delete();
});

test("a point that cannot be projected on a face frees the projection", () => {
  const cylinder = makeCylinder(4, 10);
  const faces = cylinder.faces;
  const side = faces.find((face) => face.geomType === "CYLINDRE") as Face;

  const projections = trackConstructor("GeomAPI_ProjectPointOnSurf");

  // Every point around the cylinder is as close to a point on its axis.
  expect(() => side.uvCoordinates([0, 0, 5])).toThrow();
  expect(() => side.normalAt([0, 0, 5])).toThrow();

  expect(projections).toHaveLength(2);
  expect(projections.filter((handle) => !handle.isDeleted())).toHaveLength(0);

  faces.forEach((face) => face.delete());
  cylinder.delete();
});

test("measuring a distance frees the tool that measures it", () => {
  const a = rawBox();
  const b = rawBox().translate([15, 0, 0]);

  const tools = trackConstructor("BRepExtrema_DistShapeShape");

  expect(measureDistanceBetween(a, b)).toBeCloseTo(5);

  expect(tools).toHaveLength(1);
  expect(tools.filter((handle) => !handle.isDeleted())).toHaveLength(0);

  a.delete();
  b.delete();
});

const wavyDrawing = () =>
  draw([0, 5])
    .lineTo([20, 5])
    .smoothSplineTo([35, -25], { endTangent: [0, -1] })
    .smoothSplineTo([20, -75], { endTangent: [0, -1] })
    .lineTo([0, -75])
    .close();

test.each<[string, string[], () => void]>([
  [
    "splitting with a plane",
    [
      "gp_Pln",
      "BRepBuilderAPI_MakeFace",
      "NCollection_List_TopoDS_Shape",
      "BRepAlgoAPI_Splitter",
      "Bnd_Box",
    ],
    () => {
      const { positive, negative } = rawBox().split("XY", 10);
      positive?.delete();
      negative?.delete();
    },
  ],
  [
    "cutting with a plane",
    [
      "gp_Pln",
      "BRepBuilderAPI_MakeFace",
      "BRepPrimAPI_MakeHalfSpace",
      "BRepAlgoAPI_Cut",
    ],
    () => rawBox().cutPlane("XY", 10)?.delete(),
  ],
  [
    "a shell",
    ["NCollection_List_TopoDS_Shape", "BRepOffsetAPI_MakeThickSolid"],
    () =>
      rawBox()
        .shell(1, (f) => f.inPlane("XY", 30))
        .delete(),
  ],
  ["a mirror", ["gp_Ax2"], () => rawBox().mirror("YZ").delete()],
  [
    "an ellipsoid",
    [
      "gp_Sphere",
      "Geom_SphericalSurface",
      "gp_GTrsf",
      "gp_Ax1",
      "gp_Pnt",
      "BRepBuilderAPI_MakeShell",
      "BRepBuilderAPI_Sewing",
      "ShapeFix_Solid",
    ],
    () => makeEllipsoid(20, 6, 6).delete(),
  ],
  [
    "welding and making a solid",
    ["BRepBuilderAPI_Sewing", "ShapeFix_Solid"],
    () => {
      const { faces } = rawBox();
      weldShellsAndFaces(faces).delete();
      makeSolid(faces).delete();
    },
  ],
  [
    "punching a hole",
    ["BRepFeat_MakeDPrism"],
    () => {
      const box = rawBox();
      drawSingleCircle(2)
        .punchHole(box, (f) => f.inPlane("XY", 30))
        .delete();
    },
  ],
  [
    "a projection",
    [
      "HLRBRep_Algo",
      "HLRAlgo_Projector",
      "HLRBRep_HLRToShape",
      "BRepAdaptor_Curve",
      "gp_Circ2d",
      "gp_Ax22d",
      "NCollection_Array1_gp_Pnt2d",
    ],
    () => {
      drawProjection(makeCylinder(4, 10), "top");
      drawProjection(
        wavyDrawing().sketchOnPlane("XY").extrude(5) as Solid,
        "top"
      );
    },
  ],
  [
    "the outline of a face",
    ["BRepAdaptor_Curve2d"],
    () => drawFaceOutline(rawBox().faces[0]),
  ],
  [
    "an interpolated drawing",
    ["NCollection_Array1_gp_Pnt2d", "Geom2dAPI_PointsToBSpline", "gp_Pnt2d"],
    () =>
      drawPointsInterpolation([
        [0, 0],
        [3, 4],
        [6, 1],
      ]),
  ],
  [
    "offsetting curves",
    [
      "Geom2dConvert_ApproxCurve",
      "gp_Circ2d",
      "Geom2d_Circle",
      "Geom2d_OffsetCurve",
    ],
    () => wavyDrawing().offset(1).offset(0.5),
  ],
  [
    "measuring from a curve",
    ["Geom2dAPI_ExtremaCurveCurve", "Geom2dAPI_ProjectPointOnCurve"],
    () => {
      const [line, spline] = wavyDrawing().blueprint.curves;
      line.distanceFrom(spline);
      expect(() => spline.parameter([100, 100])).toThrow();
    },
  ],
  [
    "cutting a drawing",
    ["Geom2dAPI_ProjectPointOnCurve", "Geom2dAdaptor_Curve"],
    () => drawSingleEllipse(8, 3).cut(drawSingleCircle(4)),
  ],
  [
    "an SVG path",
    ["Geom2dAdaptor_Curve", "Geom2dConvert_ApproxCurve"],
    () => wavyDrawing().offset(1).toSVG(),
  ],
  [
    "a STEP file",
    [
      "STEPCAFControl_Writer",
      "XSControl_WorkSession",
      "Message_ProgressRange",
      "TDocStd_Document",
    ],
    () => exportSTEP([{ shape: rawBox() }], { unit: "MM" }),
  ],
])("%s frees what it builds", (_, classNames, run) => {
  const tracked = classNames.map(
    (name) => [name, trackConstructor(name)] as const
  );

  run();

  for (const [name, made] of tracked) {
    expect(made.length, `${name} built`).toBeGreaterThan(0);
    expect(
      made.filter((handle) => !handle.isDeleted()),
      `${name} kept`
    ).toHaveLength(0);
  }
});

test("the triangulation of a face deletes the nodes it reads", () => {
  const box = rawBox();
  const [face] = box.faces;

  expect(face.triangulation()).toBeNull();

  getOC().ReplicadMeshExtractor.mesh(box.wrapped, 0.1, 0.1);
  const tracked = [
    trackMethod("Poly_Triangulation", "Node"),
    trackMethod("Poly_Triangulation", "Normal"),
    trackMethod("Poly_Triangulation", "Triangle"),
  ];
  expect(face.triangulation()?.trianglesIndexes).toHaveLength(6);

  const made = tracked.flat();
  expect(made.length).toBeGreaterThan(0);
  expect(made.filter((handle) => !handle.isDeleted())).toHaveLength(0);

  face.delete();
  box.delete();
});

test("the center of mass deletes the point it reads", () => {
  const box = rawBox();
  const properties = measureShapeVolumeProperties(box);
  const points = trackMethod("GProp_GProps", "CentreOfMass");

  expect(properties.centerOfMass[2]).toBeCloseTo(15);

  expect(points).toHaveLength(1);
  expect(points[0].isDeleted()).toBe(true);

  properties.delete();
  box.delete();
});

test("a plane that misses the shape frees its builders too", () => {
  const builders = trackConstructor("BRepAlgoAPI_Splitter");

  const { positive, negative } = rawBox().split("XY", 100);

  expect(positive).toBeNull();
  negative?.delete();
  expect(builders).toHaveLength(1);
  expect(builders[0].isDeleted()).toBe(true);
});
