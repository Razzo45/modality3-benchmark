----------------------------------------------------------------

Hi - I'm the creative lead at a small studio that does product and
food visuals for the web. We've been doing hard objects
procedurally and want to see if the same approach survives
something soft, wet and organic. The test piece is a pomegranate,
cut open, sitting on a plain surface.

Built entirely in three.js in the browser - no models, no image
textures, no external files. Skin, pith, membrane and every seed
generated in code.

The whole point of this one is the inside. A pomegranate is
interesting because of what's packed in it: the pale pith, the
chambers, and hundreds of seeds (arils) that each look like a
separate little jewel of juice. If the cut face is a red disc with
dots on it, the piece has failed, however nice the outside is.

What it should look like:

- The cut face is the hero. Arils packed into irregular chambers,
  separated by pale membrane, the way they are in the reference
  photo. A few hundred of them, each one its own shape, not a
  pattern.
- Each aril should read as wet and translucent, with a highlight.
  We should feel the juice. A few loose ones spilled on the surface
  next to the fruit.
- The skin is leathery and a slightly different red from the
  inside, with some blotching, and a bit of the crown (the calyx)
  still on top.
- It should look right from any angle on the turntable, including
  straight down into the cut face.

Controls:

- Turntable speed.
- Explode slider that pulls the arils out of their chambers so we
  can see the structure, and puts them back.
- A seed number so the packing changes and we get a different
  fruit each time.

Technical requirements:

- One self-contained HTML file. three.js r128 from a CDN is fine;
  nothing else loaded from outside the file.
- Target: 60 fps on a mid-range Microsoft Surface Pro 11 with the
  default settings, with an fps counter on the page
- Works in Chrome and Edge, handles resize. Drag to orbit.
- Your own code, organized so another artist can find the aril
  packing and the material settings and adjust them.

Reference: attached two photos of a halved pomegranate. Use it for how
the arils pack in wedges around the pith and how the membrane shows
between them.

Delivery: the HTML file
