# My Terrain Generator

A from-scratch heightfield terrain renderer in **raw WebGL2**: no three.js, no
libraries, no build step. The goal is learning, so every step from "random
numbers" to "triangles on screen" is plain, commented code.

## Running it

ES modules won't load from `file://`, so serve the folder with any static server:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Any static host works too (GitHub Pages,
Netlify, an artifact link…).

Controls: drag to look, **WASD** to move, **Q/E** down/up, **Shift** to go faster.

## How it works (read the files in this order)

| Step | File | What happens |
|------|------|--------------|
| 1 | `src/noise.js` | Perlin noise + fBm: stack octaves of smooth noise into hill shapes |
| 2 | `src/heightfield.js` | Sample fBm on an N×N grid → `Float32Array` of heights (0..1) |
| 3 | `src/mesh.js` | One vertex per grid point, two triangles per grid square, normals from neighbouring heights |
| 4 | `src/renderer.js` | Upload buffers, compile shaders, **`gl.drawElements(gl.TRIANGLES, …)`** |
| 5 | `src/camera.js`, `src/math.js` | Fly camera, perspective + view matrices |
| – | `src/main.js` | Glue: UI → generate → upload → render loop |

The heightfield (what the terrain *is*) is deliberately separate from the mesh
and renderer (how it's *drawn*). Every optimization below only replaces steps 3–4.

### Why WebGL2?

* It's basically **OpenGL ES 3.0**, so OpenGL books and tutorials
  (learnopengl.com and others) translate almost line for line.
* It runs in every current browser, on any machine, including in the cloud.
* DirectX doesn't exist in browsers. **WebGPU** is the modern alternative
  (designed like Vulkan/DX12/Metal) and has compute shaders, which are nice for
  generating terrain on the GPU. It also has more boilerplate. Learn the ideas here
  and porting later will be easy.

## Roadmap: optimization steps

This version is intentionally **brute force**: one giant mesh, every triangle
drawn every frame, no matter how far away or whether it's even on screen.
Try the 1025×1025 grid (2 million triangles) to feel where it starts to hurt.
On a real GPU it's usually the *CPU mesh build* that hurts first, not the drawing.

Recommended order:

1. **Chunks + frustum culling** *(recommended first step)*.
   Split the terrain into tiles (e.g. 64×64 quads each), give each a bounding
   box, and skip tiles outside the camera's view. It's simple, it doubles or triples
   speed right away, and it's the foundation every LOD scheme below is built on.
2. **GeoMipMapping** (de Boer, 2000). Each chunk keeps several versions at
   lower resolution (every 2nd, 4th, 8th vertex…) and picks one by distance. You
   have to deal with **cracks** where neighbours differ, using edge stitching or skirts.
   Not outdated: it's still a clear, practical technique and a great lesson.
3. **Move the heightmap to the GPU**. Store heights in a texture and have the
   vertex shader displace one reusable flat grid. This removes per-chunk vertex
   buffers and is how modern terrain renderers work.
4. **Quadtree LOD → CDLOD** (Strugar, 2009). A quadtree picks node sizes by
   distance, and **geomorphing** in the vertex shader blends between levels so
   nothing pops. It's roughly the modern standard for heightfields, and it combines 1–3.
5. Alternatives to know about: **geometry clipmaps** (Losasso & Hoppe;
   nested rings around the camera), and the older **ROAM** / per-triangle CPU
   schemes, which *are* outdated because GPUs prefer big static batches.
   Mesh shaders and hardware tessellation are the cutting edge but aren't
   available in WebGL/WebGPU.

Other directions worth exploring: erosion simulation, texture splatting,
shadows, water, infinite/streaming terrain (a natural fit with chunks).
