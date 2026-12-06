import { afterEach, expect, test } from "vitest";
import type { TopoDS_Shape } from "replicad-opencascadejs";
import {
  deserializeShape,
  drawRectangle,
  getOC,
  makeBezierCurve,
  makeCompound,
  makeLine,
  makeThreePointArc,
  Plane,
  Solid,
  Vector,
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
