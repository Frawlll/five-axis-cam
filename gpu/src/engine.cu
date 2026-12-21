// Five-axis CAM GPU engine: host half.
//
// A small stand-alone process. It keeps one triangle mesh (plus a BVH) in
// video memory and answers geometry queries from the Node server over stdin
// and stdout with length-prefixed binary frames, all little-endian:
//
//   request  : u32 length | u8 op | payload[length - 1]
//   response : u32 length | u8 status (0 ok, 1 error) | u8 op | data
//
// A tool travels as: i32 count, then count x (kind, h0, r0, h1) f32, then
// count x (r1, ring, phase, part) f32, then (length, radius, cutLength,
// cutRadius) f32. Positions are work coordinates in millimetres.
//
//   PING        -> u32 version, u32 smMajor, smMinor, mpCount, u64 vramTotal,
//                  u64 vramFree, char name[64]
//   LOAD        <- u32 count, f32 pos[9 * count], [f32 normals[9 * count]]
//              -> i32 triangles, i32 nodes, f32 bmin[3], f32 bmax[3]
//   RAYGRID     <- f32 x0, y0, zTop, dx, dy, u32 nx, ny
//              -> per cell: f32 z, f32 normal[3], i32 triangle
//   DROP        <- tool, u32 count, f32 drives[6 * count] (x y z, i j k)
//              -> per drive: f32 travel, f32 normal[3], i32 triangle
//   CLEAR       <- tool, u32 count, f32 poses[6 * count]
//              -> per pose: f32 lift, u32 parts, u8 ok
//   STOCK_INIT  <- u32 nx, ny, f32 x0, y0, dx, dy, topZ, cx, cy, radius,
//                  u32 shape (0 box, 1 cylinder)
//   STOCK_CARVE <- tool, u32 count, f32 poses[6 * count]
//   STOCK_GET   -> f32 top[nx * ny]      STOCK_SET <- f32 top[nx * ny]
//   SOLID_SET   <- u32 nx, ny, nz, f64 x0, y0, z0, h, u8 cells[nx * ny * nz]
//                  (the head alone, or with no size, lets the cells go)
//   SOLID_GET   -> the head, then the cells
//   SOLID_CARVE <- tool, u32 count, f32 poses[6 * count]: empties the cells
//                  inside the cutting end at each pose
//   SOLID_RAY   <- u32 count, f32 rows[6 * count] (x y z, dx dy dz)
//              -> per row: f32 how far material runs from the point along
//                  the direction before the first empty cell

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <cmath>
#include <vector>
#include <thread>
#include <atomic>
#include <algorithm>
#include <string>
#include <chrono>
#include <io.h>
#include <fcntl.h>
#include <cuda_runtime.h>

#include "kernels.cuh"

enum Op {
  OP_PING = 1, OP_LOAD = 2, OP_UNLOAD = 3, OP_RAYGRID = 4, OP_DROP = 5, OP_CLEAR = 6,
  OP_STOCK_INIT = 7, OP_STOCK_CARVE = 8, OP_STOCK_GET = 9, OP_STOCK_SET = 10, OP_SHUTDOWN = 11,
  OP_SOLID_SET = 12, OP_SOLID_GET = 13, OP_SOLID_CARVE = 14, OP_SOLID_RAY = 15,
  OP_SOLID_RANGE = 16, OP_SOLID_HIGH = 17, OP_FREE = 18
};

#define CUDA_CHECK(x) do { cudaError_t e_ = (x); if (e_ != cudaSuccess) { \
  fprintf(stderr, "[gpu] CUDA error %s at %d: %s\n", cudaGetErrorString(e_), __LINE__, #x); exit(2); } } while (0)

static double msSince(std::chrono::steady_clock::time_point t) {
  return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t).count();
}

// -------------------------------------------------------------- BVH build
// Median split on the widest axis of the triangle centres, four triangles
// per leaf. Wide ranges build on their own threads.

struct BuildCtx {
  std::vector<int>& order;
  const float* cen;
  const float* pos;
  std::vector<float4>& nb;
  std::vector<float4>& nx;
  std::vector<int4>& meta;
  std::atomic<int> next{1};
  std::atomic<int> threads{0};
};

static void buildNode(BuildCtx& c, int idx, int lo, int hi, int depth) {
  float bmin[3] = {INFINITY, INFINITY, INFINITY}, bmax[3] = {-INFINITY, -INFINITY, -INFINITY};
  float cmin[3] = {INFINITY, INFINITY, INFINITY}, cmax[3] = {-INFINITY, -INFINITY, -INFINITY};
  for (int k = lo; k < hi; k++) {
    int t = c.order[k];
    const float* p = c.pos + (size_t)t * 9;
    for (int v = 0; v < 3; v++) {
      for (int ax = 0; ax < 3; ax++) {
        float pv = p[v * 3 + ax];
        if (pv < bmin[ax]) bmin[ax] = pv;
        if (pv > bmax[ax]) bmax[ax] = pv;
      }
    }
    for (int ax = 0; ax < 3; ax++) {
      float cv = c.cen[(size_t)t * 3 + ax];
      if (cv < cmin[ax]) cmin[ax] = cv;
      if (cv > cmax[ax]) cmax[ax] = cv;
    }
  }
  c.nb[idx] = make_float4(bmin[0], bmin[1], bmin[2], 0.f);
  c.nx[idx] = make_float4(bmax[0], bmax[1], bmax[2], 0.f);
  if (hi - lo <= LEAF || depth >= 60) {
    c.meta[idx] = make_int4(lo, hi - lo, 0, 0);
    return;
  }
  int axis = 0;
  float ext = cmax[0] - cmin[0];
  if (cmax[1] - cmin[1] > ext) { axis = 1; ext = cmax[1] - cmin[1]; }
  if (cmax[2] - cmin[2] > ext) { axis = 2; }
  int mid = (lo + hi) / 2;
  const float* cen = c.cen;
  std::nth_element(c.order.begin() + lo, c.order.begin() + mid, c.order.begin() + hi,
    [cen, axis](int a, int b) { return cen[(size_t)a * 3 + axis] < cen[(size_t)b * 3 + axis]; });
  int c0 = c.next.fetch_add(2);
  c.meta[idx] = make_int4(c0, 0, 0, 0);
  if (hi - lo > 40000 && depth < 6 && c.threads.fetch_add(1) < 8) {
    std::thread th([&c, c0, lo, mid, depth]() { buildNode(c, c0, lo, mid, depth + 1); });
    buildNode(c, c0 + 1, mid, hi, depth + 1);
    th.join();
  } else {
    buildNode(c, c0, lo, mid, depth + 1);
    buildNode(c, c0 + 1, mid, hi, depth + 1);
  }
}

// --------------------------------------------------------------- state

static MeshGpu g_host;  // host mirror of the device descriptor

struct StockState {
  int nx = 0, ny = 0;
  float x0 = 0, y0 = 0, dx = 1, dy = 1;
  float* dTop = nullptr;
} g_stock;

// The stock as cells, in model coordinates: see the solid stock kernels.
struct SolidState {
  int nx = 0, ny = 0, nz = 0;
  double x0 = 0, y0 = 0, z0 = 0, h = 1;
  unsigned char* dVox = nullptr;
  // Each column's highest material cell, or -1: a bound from above once the
  // carving has started (kernels.cuh).
  int* dTops = nullptr;
} g_solid;

static void solidFree() {
  cudaFree(g_solid.dVox);
  cudaFree(g_solid.dTops);
  g_solid = SolidState();
}

static ToolGpu g_tool;

static void unloadMesh() {
  cudaFree(g_host.dV);
  cudaFree(g_host.dN);
  cudaFree(g_host.dNodes);
  cudaFree(g_host.dPrims);
  g_host = MeshGpu();
  CUDA_CHECK(cudaMemcpyToSymbol(d_mesh, &g_host, sizeof(MeshGpu)));
}

static void loadMesh(const uint8_t* data, size_t bytes) {
  auto t0 = std::chrono::steady_clock::now();
  if (bytes < 4) throw "load: short message";
  uint32_t count;
  memcpy(&count, data, 4);
  if (count < 1 || count > 200000000u) throw "load: bad triangle count";
  size_t need = 4 + (size_t)count * 36;
  if (bytes < need) throw "load: bad message size";
  int hasNormals = bytes - need >= (size_t)count * 36;
  const float* pos = (const float*)(data + 4);
  const float* nrm = hasNormals ? (const float*)(data + need) : nullptr;

  std::vector<float> hPos, hNrm, cen;
  float bmin[3] = {INFINITY, INFINITY, INFINITY}, bmax[3] = {-INFINITY, -INFINITY, -INFINITY};
  std::vector<int> map(count, -1);
  hPos.reserve((size_t)count * 9);
  hNrm.reserve((size_t)count * 9);
  int n = 0;
  for (uint32_t t = 0; t < count; t++) {
    const float* p = pos + (size_t)t * 9;
    bool ok = true;
    for (int k = 0; k < 9; k++) {
      if (!isfinite(p[k])) { ok = false; break; }
    }
    float fn[3] = {0.f, 0.f, 1.f};
    if (ok) {
      float e1[3] = {p[3] - p[0], p[4] - p[1], p[5] - p[2]};
      float e2[3] = {p[6] - p[0], p[7] - p[1], p[8] - p[2]};
      fn[0] = e1[1] * e2[2] - e1[2] * e2[1];
      fn[1] = e1[2] * e2[0] - e1[0] * e2[2];
      fn[2] = e1[0] * e2[1] - e1[1] * e2[0];
      float nl = sqrtf(fn[0] * fn[0] + fn[1] * fn[1] + fn[2] * fn[2]);
      if (!(nl > 1e-16f)) ok = false;  // degenerate
      else for (int k = 0; k < 3; k++) fn[k] /= nl;
    }
    if (!ok) continue;
    map[t] = n++;
    hPos.insert(hPos.end(), p, p + 9);
    for (int v = 0; v < 3; v++) {
      for (int k = 0; k < 3; k++) hNrm.push_back(fn[k]);
      for (int ax = 0; ax < 3; ax++) {
        float pv = p[v * 3 + ax];
        if (pv < bmin[ax]) bmin[ax] = pv;
        if (pv > bmax[ax]) bmax[ax] = pv;
      }
    }
  }
  if (n < 1) throw "load: the model has no valid triangles";
  if (nrm) {
    // Supplied normals replace the face normals, kept per corner so the
    // surface shades and the tool axes stay smooth across shared edges.
    for (uint32_t t = 0; t < count; t++) {
      if (map[t] < 0) continue;
      for (int v = 0; v < 3; v++) {
        float nn[3];
        bool ok = true;
        float l2 = 0.f;
        for (int k = 0; k < 3; k++) {
          float value = nrm[(size_t)t * 9 + v * 3 + k];
          if (!isfinite(value)) { ok = false; value = 0.f; }
          nn[k] = value;
          l2 += value * value;
        }
        if (!ok || !(l2 > 1e-20f)) continue;
        float inv = 1.f / sqrtf(l2);
        for (int k = 0; k < 3; k++) hNrm[(size_t)map[t] * 9 + v * 3 + k] = nn[k] * inv;
      }
    }
  }

  cen.resize((size_t)n * 3);
  for (int t = 0; t < n; t++) {
    const float* p = &hPos[(size_t)t * 9];
    for (int ax = 0; ax < 3; ax++) cen[(size_t)t * 3 + ax] = (p[ax] + p[3 + ax] + p[6 + ax]) / 3.f;
  }
  std::vector<int> order(n);
  for (int i = 0; i < n; i++) order[i] = i;
  size_t maxNodes = (size_t)n * 2 + 8;
  std::vector<float4> nb(maxNodes), nx(maxNodes);
  std::vector<int4> meta(maxNodes);
  int nodeCount;
  {
    BuildCtx c{order, cen.data(), hPos.data(), nb, nx, meta};
    buildNode(c, 0, 0, n, 0);
    nodeCount = c.next.load();
  }
  auto t1 = std::chrono::steady_clock::now();

  std::vector<float4> hV((size_t)n * 3), hN((size_t)n * 3);
  std::vector<int> prims(n);
  for (int t = 0; t < n; t++) {
    for (int v = 0; v < 3; v++) {
      const float* p = &hPos[(size_t)t * 9 + v * 3];
      const float* q = &hNrm[(size_t)t * 9 + v * 3];
      hV[(size_t)t * 3 + v] = make_float4(p[0], p[1], p[2], 0.f);
      hN[(size_t)t * 3 + v] = make_float4(q[0], q[1], q[2], 0.f);
    }
  }
  // A leaf's "first prim" indexes the reordered triangle list.
  for (int i = 0; i < nodeCount; i++) {
    if (meta[i].y > 0) {
      int start = meta[i].x, cnt = meta[i].y;
      for (int k = 0; k < cnt; k++) prims[start + k] = order[start + k];
    }
  }
  std::vector<BVHNode> hNodes(nodeCount);
  for (int i = 0; i < nodeCount; i++) {
    hNodes[i].bmin = nb[i];
    hNodes[i].bmax = nx[i];
    hNodes[i].meta = meta[i];
  }

  unloadMesh();
  MeshGpu h = {};
  CUDA_CHECK(cudaMalloc(&h.dV, hV.size() * sizeof(float4)));
  CUDA_CHECK(cudaMalloc(&h.dN, hN.size() * sizeof(float4)));
  CUDA_CHECK(cudaMalloc(&h.dNodes, (size_t)nodeCount * sizeof(BVHNode)));
  CUDA_CHECK(cudaMalloc(&h.dPrims, prims.size() * sizeof(int)));
  CUDA_CHECK(cudaMemcpy(h.dV, hV.data(), hV.size() * sizeof(float4), cudaMemcpyHostToDevice));
  CUDA_CHECK(cudaMemcpy(h.dN, hN.data(), hN.size() * sizeof(float4), cudaMemcpyHostToDevice));
  CUDA_CHECK(cudaMemcpy(h.dNodes, hNodes.data(), (size_t)nodeCount * sizeof(BVHNode), cudaMemcpyHostToDevice));
  CUDA_CHECK(cudaMemcpy(h.dPrims, prims.data(), prims.size() * sizeof(int), cudaMemcpyHostToDevice));
  h.triCount = n;
  h.nodeCount = nodeCount;
  for (int ax = 0; ax < 3; ax++) {
    h.bmin[ax] = bmin[ax];
    h.bmax[ax] = bmax[ax];
  }
  g_host = h;
  CUDA_CHECK(cudaMemcpyToSymbol(d_mesh, &g_host, sizeof(MeshGpu)));
  auto t2 = std::chrono::steady_clock::now();
  fprintf(stderr, "[gpu] loaded %d triangles, %d BVH nodes: build %.0f ms, upload %.0f ms\n", n, nodeCount,
    msSince(t0), std::chrono::duration<double, std::milli>(t2 - t1).count());
}

// ------------------------------------------------------------ message I/O

struct DeviceBuf {
  void* p = nullptr;
  size_t cap = 0;
  void ensure(size_t bytes) {
    if (bytes > cap) {
      if (p) cudaFree(p);
      cap = bytes * 2 + (1u << 20);
      CUDA_CHECK(cudaMalloc(&p, cap));
    }
  }
};

static DeviceBuf inBuf, outBuf;

static const uint8_t* parseTool(const uint8_t* d) {
  int n;
  memcpy(&n, d, 4);
  d += 4;
  if (n < 1 || n > MAXP) throw "tool: bad primitive count";
  g_tool.n = n;
  memset(g_tool.pa, 0, sizeof(g_tool.pa));
  memset(g_tool.pb, 0, sizeof(g_tool.pb));
  memcpy(g_tool.pa, d, (size_t)n * 16);
  d += (size_t)n * 16;
  memcpy(g_tool.pb, d, (size_t)n * 16);
  d += (size_t)n * 16;
  memcpy(&g_tool.info, d, 16);
  d += 16;
  return d;
}

static int dropMode() {
  bool pureBall = g_tool.n == 1 && (int)g_tool.pa[0].x == 0 && g_tool.pb[0].y == 0.f;
  if (pureBall) return 0;
  bool flatOnly = true;
  for (int k = 0; k < g_tool.n; k++) {
    unsigned part = (unsigned)g_tool.pb[k].w;
    if (part & PART_HOLDER) continue;
    if ((int)g_tool.pa[k].x != 1 || g_tool.pa[k].z != g_tool.pb[k].x || g_tool.pa[k].y != 0.f) flatOnly = false;
  }
  return flatOnly ? 1 : 2;
}

static void writeFrame(uint8_t status, uint8_t op, const void* data, size_t n) {
  uint8_t head[6];
  uint32_t len = (uint32_t)(2 + n);
  memcpy(head, &len, 4);
  head[4] = status;
  head[5] = op;
  fwrite(head, 1, 6, stdout);
  if (n) fwrite(data, 1, n, stdout);
  fflush(stdout);
}

static bool handleMessage(uint8_t op, const uint8_t* d, size_t n) {
  std::vector<uint8_t> h;
  auto t0 = std::chrono::steady_clock::now();
  switch (op) {
    case OP_PING: {
      cudaDeviceProp p;
      CUDA_CHECK(cudaGetDeviceProperties(&p, 0));
      size_t freeB = 0, totalB = 0;
      CUDA_CHECK(cudaMemGetInfo(&freeB, &totalB));
      struct { uint32_t version, smMajor, smMinor, mpCount; uint64_t vramTotal, vramFree; char name[64]; } r;
      memset(&r, 0, sizeof(r));
      r.version = 1;
      r.smMajor = p.major;
      r.smMinor = p.minor;
      r.mpCount = p.multiProcessorCount;
      r.vramTotal = totalB;
      r.vramFree = freeB;
      strncpy(r.name, p.name, 63);
      writeFrame(0, op, &r, sizeof(r));
      return true;
    }
    case OP_SHUTDOWN:
      return false;
    case OP_LOAD: {
      loadMesh(d, n);
      struct { int32_t triangles, nodes; float bmin[3], bmax[3]; } r;
      r.triangles = g_host.triCount;
      r.nodes = g_host.nodeCount;
      for (int k = 0; k < 3; k++) {
        r.bmin[k] = g_host.bmin[k];
        r.bmax[k] = g_host.bmax[k];
      }
      writeFrame(0, op, &r, sizeof(r));
      return true;
    }
    case OP_UNLOAD:
      unloadMesh();
      writeFrame(0, op, nullptr, 0);
      return true;
    case OP_RAYGRID: {
      if (n != 28) throw "raygrid: bad size";
      if (!g_host.triCount) throw "raygrid: no model loaded";
      float f[5];
      uint32_t g[2];
      memcpy(f, d, 20);
      memcpy(g, d + 20, 8);
      int nx = (int)g[0], ny = (int)g[1];
      if (nx < 1 || ny < 1 || (uint64_t)nx * ny > 400000000ULL) throw "raygrid: bad grid";
      size_t cells = (size_t)nx * ny;
      outBuf.ensure(cells * 20);
      float* dZ = (float*)outBuf.p;
      float3* dN = (float3*)(dZ + cells);
      int* dT = (int*)(dN + cells);
      kRayGrid<<<(int)((cells + 127) / 128), 128>>>(f[0], f[1], f[2], f[3], f[4], nx, ny, dZ, dN, dT);
      CUDA_CHECK(cudaGetLastError());
      h.resize(cells * 20);
      CUDA_CHECK(cudaMemcpy(h.data(), dZ, cells * 4, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cells * 4, dN, cells * 12, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cells * 16, dT, cells * 4, cudaMemcpyDeviceToHost));
      break;
    }
    case OP_DROP: {
      const uint8_t* p = parseTool(d);
      uint32_t count;
      memcpy(&count, p, 4);
      p += 4;
      if (n != (size_t)(p - d) + (size_t)count * 24) throw "drop: bad size";
      if (!g_host.triCount) throw "drop: no model loaded";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      size_t cnt = count;
      inBuf.ensure(cnt * 24);
      outBuf.ensure(cnt * 20);
      float* dIn = (float*)inBuf.p;
      float* dL = (float*)outBuf.p;
      float3* dN = (float3*)(dL + cnt);
      int* dT = (int*)(dN + cnt);
      CUDA_CHECK(cudaMemcpy(dIn, p, cnt * 24, cudaMemcpyHostToDevice));
      kDrop<<<(int)((cnt + 127) / 128), 128>>>(dIn, (int)cnt, g_tool, dropMode(), dL, dN, dT);
      CUDA_CHECK(cudaGetLastError());
      h.resize(cnt * 20);
      CUDA_CHECK(cudaMemcpy(h.data(), dL, cnt * 4, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cnt * 4, dN, cnt * 12, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cnt * 16, dT, cnt * 4, cudaMemcpyDeviceToHost));
      break;
    }
    // The same request and answer; OP_FREE asks only whether the tool is
    // clear as given, the search stopping at the first contact.
    case OP_CLEAR:
    case OP_FREE: {
      const uint8_t* p = parseTool(d);
      uint32_t count;
      memcpy(&count, p, 4);
      p += 4;
      if (n != (size_t)(p - d) + (size_t)count * 24) throw "clear: bad size";
      if (!g_host.triCount) throw "clear: no model loaded";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      size_t cnt = count;
      inBuf.ensure(cnt * 24);
      outBuf.ensure(cnt * 12);
      float* dIn = (float*)inBuf.p;
      float* dL = (float*)outBuf.p;
      unsigned* dP = (unsigned*)(dL + cnt);
      unsigned char* dOk = (unsigned char*)(dP + cnt);
      CUDA_CHECK(cudaMemcpy(dIn, p, cnt * 24, cudaMemcpyHostToDevice));
      kClear<<<(int)((cnt + 127) / 128), 128>>>(dIn, (int)cnt, g_tool, 0.002f, dL, dP, dOk, op == OP_FREE);
      CUDA_CHECK(cudaGetLastError());
      h.resize(cnt * 9);
      CUDA_CHECK(cudaMemcpy(h.data(), dL, cnt * 4, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cnt * 4, dP, cnt * 4, cudaMemcpyDeviceToHost));
      CUDA_CHECK(cudaMemcpy(h.data() + cnt * 8, dOk, cnt, cudaMemcpyDeviceToHost));
      break;
    }
    case OP_STOCK_INIT: {
      if (n != 44) throw "stock init: bad size";
      uint32_t g[2], shape;
      float f[8];
      memcpy(g, d, 8);
      memcpy(f, d + 8, 32);
      memcpy(&shape, d + 40, 4);
      int nx = (int)g[0], ny = (int)g[1];
      if (nx < 1 || ny < 1 || (uint64_t)nx * ny > 400000000ULL) throw "stock: bad grid";
      cudaFree(g_stock.dTop);
      CUDA_CHECK(cudaMalloc(&g_stock.dTop, (size_t)nx * ny * 4));
      g_stock.nx = nx;
      g_stock.ny = ny;
      g_stock.x0 = f[0];
      g_stock.y0 = f[1];
      g_stock.dx = f[2];
      g_stock.dy = f[3];
      size_t cells = (size_t)nx * ny;
      kStockInit<<<(int)((cells + 127) / 128), 128>>>(g_stock.dTop, nx, ny, f[0], f[1], f[2], f[3], f[4], (int)shape, f[5], f[6], f[7]);
      CUDA_CHECK(cudaGetLastError());
      CUDA_CHECK(cudaDeviceSynchronize());
      writeFrame(0, op, nullptr, 0);
      return true;
    }
    case OP_STOCK_CARVE: {
      if (!g_stock.dTop) throw "carve: no stock grid";
      const uint8_t* p = parseTool(d);
      uint32_t count;
      memcpy(&count, p, 4);
      p += 4;
      if (n != (size_t)(p - d) + (size_t)count * 24) throw "carve: bad size";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      inBuf.ensure((size_t)count * 24);
      CUDA_CHECK(cudaMemcpy(inBuf.p, p, (size_t)count * 24, cudaMemcpyHostToDevice));
      // A thread for each row of columns in the tool's box (kernels.cuh, kCarve).
      int wide = (int)ceil((g_tool.info.x + 2.0 * g_tool.info.y) / fminf(g_stock.dx, g_stock.dy)) + 2;
      long long rows = (long long)count * wide;
      kCarve<<<(int)((rows + 127) / 128), 128>>>((float*)inBuf.p, (int)count, g_tool, g_stock.dTop,
        g_stock.nx, g_stock.ny, g_stock.x0, g_stock.y0, g_stock.dx, g_stock.dy, wide);
      CUDA_CHECK(cudaGetLastError());
      CUDA_CHECK(cudaDeviceSynchronize());
      writeFrame(0, op, nullptr, 0);
      return true;
    }
    case OP_STOCK_GET: {
      if (!g_stock.dTop) throw "stock: no stock grid";
      size_t cells = (size_t)g_stock.nx * g_stock.ny;
      h.resize(cells * 4);
      CUDA_CHECK(cudaMemcpy(h.data(), g_stock.dTop, cells * 4, cudaMemcpyDeviceToHost));
      break;
    }
    case OP_STOCK_SET: {
      if (!g_stock.dTop) throw "stock: no stock grid";
      size_t cells = (size_t)g_stock.nx * g_stock.ny;
      if (n != cells * 4) throw "stock: bad size";
      CUDA_CHECK(cudaMemcpy(g_stock.dTop, d, cells * 4, cudaMemcpyHostToDevice));
      writeFrame(0, op, nullptr, 0);
      return true;
    }
    case OP_SOLID_SET: {
      if (n != 44 && n < 41) throw "solid: bad size";
      uint32_t g[3];
      double f[4];
      memcpy(g, d, 12);
      memcpy(f, d + 12, 32);
      solidFree();
      if (g[0] && g[1] && g[2]) {
        if ((uint64_t)g[0] * g[1] * g[2] > 440000000ULL || !(f[3] > 0)) throw "solid: bad grid";
        size_t cells = (size_t)g[0] * g[1] * g[2];
        if (n != 44 + cells) throw "solid: bad size";
        CUDA_CHECK(cudaMalloc(&g_solid.dVox, cells));
        CUDA_CHECK(cudaMemcpy(g_solid.dVox, d + 44, cells, cudaMemcpyHostToDevice));
        size_t columns = (size_t)g[0] * g[1];
        CUDA_CHECK(cudaMalloc(&g_solid.dTops, columns * 4));
        kSolidTops<<<(int)((columns + 127) / 128), 128>>>(g_solid.dVox, (int)g[0], (int)g[1], (int)g[2], g_solid.dTops);
        CUDA_CHECK(cudaGetLastError());
        CUDA_CHECK(cudaDeviceSynchronize());
        g_solid.nx = (int)g[0];
        g_solid.ny = (int)g[1];
        g_solid.nz = (int)g[2];
        g_solid.x0 = f[0];
        g_solid.y0 = f[1];
        g_solid.z0 = f[2];
        g_solid.h = f[3];
      }
      writeFrame(0, op, nullptr, 0);
      return true;
    }
    case OP_SOLID_GET: {
      size_t cells = (size_t)g_solid.nx * g_solid.ny * g_solid.nz;
      if (!cells) throw "solid: no stock cells";
      h.resize(44 + cells);
      uint32_t g[3] = {(uint32_t)g_solid.nx, (uint32_t)g_solid.ny, (uint32_t)g_solid.nz};
      double f[4] = {g_solid.x0, g_solid.y0, g_solid.z0, g_solid.h};
      memcpy(h.data(), g, 12);
      memcpy(h.data() + 12, f, 32);
      CUDA_CHECK(cudaMemcpy(h.data() + 44, g_solid.dVox, cells, cudaMemcpyDeviceToHost));
      break;
    }
    case OP_SOLID_CARVE: {
      if (!g_solid.dVox) throw "solid carve: no stock cells";
      const uint8_t* p = parseTool(d);
      uint32_t count;
      memcpy(&count, p, 4);
      p += 4;
      if (n != (size_t)(p - d) + (size_t)count * 24) throw "solid carve: bad size";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      float R = g_tool.info.w, L = g_tool.info.z;
      int span = (int)ceil(sqrt((double)L * L + 4.0 * R * R) / g_solid.h) + 3;
      inBuf.ensure((size_t)count * 24);
      CUDA_CHECK(cudaMemcpy(inBuf.p, p, (size_t)count * 24, cudaMemcpyHostToDevice));
      // A thread for each line of the box's cells (kernels.cuh, kSolidCarve).
      long long threads = (long long)count * (long long)span * span;
      kSolidCarve<<<(int)((threads + 127) / 128), 128>>>((float*)inBuf.p, (int)count, g_tool, g_solid.dVox,
        g_solid.nx, g_solid.ny, g_solid.nz, g_solid.x0, g_solid.y0, g_solid.z0, g_solid.h, span, R, L, g_solid.dTops);
      CUDA_CHECK(cudaGetLastError());
      CUDA_CHECK(cudaDeviceSynchronize());
      writeFrame(0, op, nullptr, 0);
      return true;
    }
    case OP_SOLID_RAY: {
      if (!g_solid.dVox) throw "solid ray: no stock cells";
      uint32_t count;
      memcpy(&count, d, 4);
      if (n != 4 + (size_t)count * 24) throw "solid ray: bad size";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      size_t cnt = count;
      inBuf.ensure(cnt * 24);
      outBuf.ensure(cnt * 4);
      CUDA_CHECK(cudaMemcpy(inBuf.p, d + 4, cnt * 24, cudaMemcpyHostToDevice));
      kSolidRay<<<(int)((cnt + 127) / 128), 128>>>((float*)inBuf.p, (int)cnt, g_solid.dVox,
        g_solid.nx, g_solid.ny, g_solid.nz, g_solid.x0, g_solid.y0, g_solid.z0, g_solid.h, (float*)outBuf.p);
      CUDA_CHECK(cudaGetLastError());
      h.resize(cnt * 4);
      CUDA_CHECK(cudaMemcpy(h.data(), outBuf.p, cnt * 4, cudaMemcpyDeviceToHost));
      break;
    }
    case OP_SOLID_RANGE:
    case OP_SOLID_HIGH: {
      if (!g_solid.dVox) throw "solid columns: no stock cells";
      uint32_t count;
      memcpy(&count, d, 4);
      if (n != 4 + (size_t)count * 16) throw "solid columns: bad size";
      if (!count) {
        writeFrame(0, op, nullptr, 0);
        return true;
      }
      size_t cnt = count;
      inBuf.ensure(cnt * 16);
      outBuf.ensure(cnt * 4);
      CUDA_CHECK(cudaMemcpy(inBuf.p, d + 4, cnt * 16, cudaMemcpyHostToDevice));
      if (op == OP_SOLID_RANGE) {
        kSolidRange<<<(int)((cnt + 127) / 128), 128>>>((float*)inBuf.p, (int)cnt, g_solid.dVox, g_solid.dTops,
          g_solid.nx, g_solid.ny, g_solid.nz, g_solid.x0, g_solid.y0, g_solid.z0, g_solid.h, (float*)outBuf.p);
      } else {
        kSolidHigh<<<(int)((cnt + 127) / 128), 128>>>((float*)inBuf.p, (int)cnt, g_solid.dTops,
          g_solid.nx, g_solid.ny, g_solid.x0, g_solid.y0, g_solid.z0, g_solid.h, (float*)outBuf.p);
      }
      CUDA_CHECK(cudaGetLastError());
      h.resize(cnt * 4);
      CUDA_CHECK(cudaMemcpy(h.data(), outBuf.p, cnt * 4, cudaMemcpyDeviceToHost));
      break;
    }
    default:
      throw "unknown op";
  }
  writeFrame(0, op, h.data(), h.size());
  fprintf(stderr, "[gpu] op %u in %.1f ms\n", op, msSince(t0));
  return true;
}

int main() {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  CUDA_CHECK(cudaSetDevice(0));
  std::vector<uint8_t> payload;
  for (;;) {
    uint32_t len;
    if (fread(&len, 1, 4, stdin) != 4) break;
    if (len < 1 || len > 0x7fffffffu) break;
    payload.resize(len);
    if (fread(payload.data(), 1, len, stdin) != len) break;
    uint8_t op = payload[0];
    try {
      if (!handleMessage(op, payload.data() + 1, len - 1)) break;
    } catch (const char* msg) {
      std::string text(msg);
      // A kernel fault is sticky: the context is unusable, so say so and quit.
      cudaError_t device = cudaDeviceSynchronize();
      cudaGetLastError();
      fprintf(stderr, "[gpu] error on op %u: %s (device: %s)\n", op, msg, cudaGetErrorString(device));
      writeFrame(1, op, text.c_str(), text.size() + 1);
      if (device != cudaSuccess) return 3;
    }
  }
  unloadMesh();
  cudaFree(g_stock.dTop);
  solidFree();
  return 0;
}
