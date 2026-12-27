import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_DATA_OFFSET,
  GPU_OP_CREATE_BIND_GROUP,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_OP_CREATE_SAMPLER,
  GPU_OP_CREATE_SHADER_MODULE,
  GPU_OP_DRAW_PRIMITIVES,
  GPU_SPACE_ARENA,
  GPU_SPACE_WASM_MEMORY,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "./gpu-command.ts"
import { decodeGpuDescriptor, encodeGpuDescriptor } from "./gpu-pipeline.ts"
import type { GpuRenderPipelineDesc } from "./gpu-pipeline.ts"
import { GpuPayloadArena } from "../host/d3d9/payload-arena.ts"

describe("gpu pipeline descriptors", () => {
  it("round-trips descriptors, mipLevels and wasm-memory space", () => {
    const buf = createGpuCommandBuffer()
    const rec = new GpuCommandRecorder(buf)
    const con = new GpuCommandRingConsumer(buf)
    const arena = new GpuPayloadArena(rec)
    const pipe: GpuRenderPipelineDesc = {
      vertex: { module: 11, entryPoint: "main" },
      vertexBuffers: [],
      colorTargets: [{ format: "canvas" }],
    }
    const p = arena.write(encodeGpuDescriptor(pipe))
    rec.recordCreateShaderModule(11, 0x10_00, 128, GPU_SPACE_WASM_MEMORY)
    rec.recordCreateRenderPipeline(12, p.offset, p.length, GPU_SPACE_ARENA)
    rec.recordCreateSampler(13, p.offset, p.length)
    rec.recordCreateBindGroup(14, p.offset, p.length)
    rec.recordDrawPrimitives(12, p.offset, p.length)
    rec.recordCreateTexture(1, 8, 4, 1, 3)

    const ops: Array<number> = []
    con.drain((d) => {
      ops.push(d.opcode)
      if (d.opcode === GPU_OP_CREATE_RENDER_PIPELINE) {
        const bytes = new Uint8Array(buf, GPU_COMMAND_DATA_OFFSET + d.a, d.b)
        expect(decodeGpuDescriptor<GpuRenderPipelineDesc>(bytes)).toEqual(pipe)
      }
      if (d.opcode === GPU_OP_CREATE_SHADER_MODULE) {
        expect(d.c).toBe(GPU_SPACE_WASM_MEMORY)
      }
    })
    expect(ops).toEqual([
      GPU_OP_CREATE_SHADER_MODULE,
      GPU_OP_CREATE_RENDER_PIPELINE,
      GPU_OP_CREATE_SAMPLER,
      GPU_OP_CREATE_BIND_GROUP,
      GPU_OP_DRAW_PRIMITIVES,
      5,
    ])
  })
})
