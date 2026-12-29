import { expect, test } from "vitest";
import {
  exportSTEP,
  getOC,
  importSTEPParts,
  makeBaseBox,
  makeCompound,
  makeCylinder,
  measureVolume,
} from "../src/index";
import type { TDF_Label } from "replicad-opencascadejs";
import type { AnyShape, ImportedSTEPPart } from "../src/index";

const deleteAll = (parts: { shape: { delete: () => void } }[]) =>
  parts.forEach(({ shape }) => shape.delete());

const bounds = ({ shape }: ImportedSTEPPart) => {
  const box = shape.boundingBox;
  const rounded = box.bounds.map((corner) =>
    corner.map((v) => Math.round(v * 1000) / 1000 + 0)
  );
  box.delete();
  return rounded;
};

test("names, colors and transparency come back from a STEP file", async () => {
  const made = [
    { shape: makeBaseBox(10, 20, 30), name: "Housing", color: "#804020" },
    {
      shape: makeCylinder(5, 40),
      name: "Stift Ø10 管",
      color: "#0a7f33",
      alpha: 0.4,
    },
  ];
  const parts = await importSTEPParts(exportSTEP(made));

  expect(parts.map(({ name, color }) => ({ name, color }))).toEqual([
    { name: "Housing", color: "#804020" },
    { name: "Stift Ø10 管", color: "#0a7f33" },
  ]);
  expect(parts[0].alpha).toBeCloseTo(1);
  expect(parts[1].alpha).toBeCloseTo(0.4);
  expect(measureVolume(parts[0].shape as any)).toBeCloseTo(6000);

  deleteAll(parts);
  deleteAll(made);
});

test("a STEP file holds a color's sRGB values", async () => {
  const shape = makeBaseBox(1, 1, 1);
  const text = await exportSTEP([{ shape, color: "#804020" }]).text();

  const [, values] = /COLOUR_RGB\s*\(\s*''\s*,([^)]*)\)/.exec(text)!;
  const channels = values.split(",").map((v) => Math.round(Number(v) * 255));
  expect(channels).toEqual([0x80, 0x40, 0x20]);

  shape.delete();
});

test("sizes are millimeters whatever the file's unit is", async () => {
  const shape = makeBaseBox(10, 20, 30);
  const blob = exportSTEP([{ shape }], { unit: "INCH", modelUnit: "MM" });
  expect(await blob.text()).toContain("'INCH'");

  const parts = await importSTEPParts(blob);
  expect(bounds(parts[0])).toEqual([
    [-5, -10, 0],
    [5, 10, 30],
  ]);

  deleteAll(parts);
  shape.delete();
});

const text = (s: string) => new (getOC().TCollection_ExtendedString)(s, true);

const at = (x: number) => {
  const oc = getOC();
  const move = new oc.gp_Trsf();
  move.SetTranslation(new oc.gp_Vec(x, 0, 0));
  return new oc.TopLoc_Location(move);
};

/** A document to give colors in ways `exportSTEP` has no words for. */
const newDocument = () => {
  const oc = getOC();
  const doc = new oc.TDocStd_Document(text("XmlOcaf"));
  const shapes = oc.XCAFDoc_DocumentTool.ShapeTool(doc.Main());
  const colors = oc.XCAFDoc_DocumentTool.ColorTool(doc.Main());
  const surface = oc.XCAFDoc_ColorType.XCAFDoc_ColorSurf;
  return {
    shapes,
    paint: (label: TDF_Label, r: number, g: number, b: number, alpha = 1) =>
      colors.SetColor(
        label,
        new oc.Quantity_ColorRGBA(r, g, b, alpha),
        surface
      ),
    toSTEP: () => {
      shapes.UpdateAssemblies();
      const writer = new oc.STEPCAFControl_Writer();
      writer.SetColorMode(true);
      writer.SetNameMode(true);
      writer.Perform(doc, "made.step", new oc.Message_ProgressRange());
      const blob = new Blob([oc.FS.readFile("/made.step") as BlobPart]);
      oc.FS.unlink("/made.step");
      return blob;
    },
  };
};

test("each use of a part comes back at its place, with its own color", async () => {
  const oc = getOC();
  const { shapes, paint, toSTEP } = newDocument();
  const box = makeBaseBox(10, 10, 10);
  const bolt = shapes.AddShape(box.wrapped, false);
  oc.TDataStd_Name.Set(bolt, text("Bolt"));
  paint(bolt, 1, 0, 0);

  // A pair of bolts, placed at 1000 in the whole.
  const pair = shapes.NewShape();
  oc.TDataStd_Name.Set(pair, text("Pair"));
  shapes.AddComponent(pair, bolt, at(0));
  const second = shapes.AddComponent(pair, bolt, at(100));
  paint(second, 0, 0, 1);
  const whole = shapes.NewShape();
  oc.TDataStd_Name.Set(whole, text("Whole"));
  shapes.AddComponent(whole, pair, at(1000));

  const parts = await importSTEPParts(toSTEP());
  expect(
    parts.map((part) => ({
      name: part.name,
      color: part.color,
      x: bounds(part)[0][0],
    }))
  ).toEqual([
    { name: "Bolt", color: "#ff0000", x: 995 },
    { name: "Bolt", color: "#0000ff", x: 1095 },
  ]);

  deleteAll(parts);
  box.delete();
});

/** The color of each face as somebody who draws the part's mesh finds it, by the middle of the face. */
const drawnColors = ({ shape, color, faceColors }: ImportedSTEPPart) => {
  const { vertices, triangles, faceGroups } = shape.mesh();
  return Object.fromEntries(
    faceGroups.map(({ start, count, faceId }) => {
      const corners = [...triangles.slice(start, start + count)];
      const middle = [0, 1, 2].map((axis) => {
        const values = corners.map((i) => vertices[i * 3 + axis]);
        return Math.round((Math.min(...values) + Math.max(...values)) / 2) + 0;
      });
      return [middle.join(), faceColors?.get(faceId)?.color ?? color];
    })
  );
};

const paintFace = (
  { shapes, paint }: ReturnType<typeof newDocument>,
  part: TDF_Label,
  shape: AnyShape,
  index: number,
  ...color: [number, number, number]
) => paint(shapes.AddSubShape(part, shape.faces[index].wrapped), ...color);

test("a color on the solid inside a part is the color of the part", async () => {
  const document = newDocument();
  const pair = makeCompound([
    makeBaseBox(10, 10, 10),
    makeBaseBox(10, 10, 10).translateX(50),
  ]);
  const part = document.shapes.AddShape(pair.wrapped, false);
  const solids = pair.solids.map((solid) =>
    document.shapes.AddSubShape(part, solid.wrapped)
  );
  document.paint(solids[0], 1, 0, 0, 0.5);
  document.paint(solids[1], 1, 0, 0, 0.5);

  const [all, ...rest] = await importSTEPParts(document.toSTEP());
  expect(rest).toEqual([]);
  expect(all.color).toBe("#ff0000");
  expect(all.alpha).toBeCloseTo(0.5);
  expect(all.faceColors).toBeUndefined();

  // Several colors: none is the color of the whole part, and a face's own wins over its solid's.
  document.paint(solids[1], 0, 0, 1);
  paintFace(document, part, pair, 0, 0, 1, 0);
  const [mixed] = await importSTEPParts(document.toSTEP());
  expect(mixed.color).toBeUndefined();
  const colors = Object.entries(drawnColors(mixed));
  const of = (from: number, to: number) =>
    colors
      .filter(([middle]) => parseInt(middle) >= from && parseInt(middle) < to)
      .map(([, color]) => color)
      .sort();
  expect(of(-5, 25)).toEqual(["#00ff00", ...Array(5).fill("#ff0000")]);
  expect(of(25, 56)).toEqual(Array(6).fill("#0000ff"));

  deleteAll([all, mixed]);
  pair.delete();
});

test("a face keeps its own color wherever its part is placed", async () => {
  const document = newDocument();
  const { shapes, paint } = document;
  const box = makeBaseBox(10, 10, 10);
  const plate = shapes.AddShape(box.wrapped, false);
  paint(plate, 1, 0, 0);
  // One face stands out, and one repeats the color of the part.
  paintFace(document, plate, box, 0, 0, 1, 0);
  paintFace(document, plate, box, 1, 1, 0, 0);

  const whole = shapes.NewShape();
  shapes.AddComponent(whole, plate, at(0));
  paint(shapes.AddComponent(whole, plate, at(100)), 0, 0, 1);

  const parts = await importSTEPParts(document.toSTEP());
  expect(parts.map((part) => part.color)).toEqual(["#ff0000", "#0000ff"]);
  parts.forEach((part, i) => {
    expect(part.faceColors?.size).toBe(1);
    const drawn = Object.values(drawnColors(part)).sort();
    const own = ["#ff0000", "#0000ff"][i];
    expect(drawn).toEqual([...Array(5).fill(own), "#00ff00"].sort());
  });

  deleteAll(parts);
  box.delete();
});

test("a part with colors on its faces only comes back with them", async () => {
  const document = newDocument();
  const box = makeBaseBox(10, 10, 10);
  const part = document.shapes.AddShape(box.wrapped, false);
  paintFace(document, part, box, 0, 0, 1, 0);

  const [one] = await importSTEPParts(document.toSTEP());
  expect(one.color).toBeUndefined();
  expect([...one.faceColors!.values()]).toEqual([
    { color: "#00ff00", alpha: 1 },
  ]);

  deleteAll([one]);
  box.delete();
});

test("a file that is not STEP is refused and leaves nothing behind", async () => {
  const before = getOC().FS.readdir("/");
  await expect(importSTEPParts(new Blob(["not a STEP file"]))).rejects.toThrow(
    "Failed to load STEP file"
  );
  expect(getOC().FS.readdir("/")).toEqual(before);
});
