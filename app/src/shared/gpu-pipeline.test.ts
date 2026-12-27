import { describe, expect, it } from "vitest"
import {
  GPU_COMMAND_DATA_OFFSET,
  GPU_OP_CREATE_RENDER_PIPELINE,
  GPU_SPACE_ARENA,
  GpuCommandRecorder,
  GpuCommandRingConsumer,
  createGpuCommandBuffer,
} from "./gpu-command.ts"
import { decodeGpuDescriptor, encodeGpuDescriptor } from "./gpu-pipeline.ts"
import type { GpuRenderPipelineDesc } from "./gpu-pipeline.ts"
import { GpuPayloadArena } from "../host/d3d9/payload-arena.ts"

describe("GPU pipeline descriptors", () => {
  it("round-trips a pipeline and marks wasm-memory shader data", () => {
    const buf = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buf)
    const desc: GpuRenderPipelineDesc = {
      vertex: { module: 1, entryPoint: "main" },
      vertexBuffers: [],
      colorTargets: [{ format: "canvas" }],
    }
    const payload = new GpuPayloadArena(recorder).write(
      encodeGpuDescriptor(desc)
    )
    recorder.recordCreateRenderPipeline(
      2,
      payload.offset,
      payload.length,
      GPU_SPACE_ARENA
    )
    let decoded: GpuRenderPipelineDesc | undefined
    new GpuCommandRingConsumer(buf).drain((cmd) => {
      if (cmd.opcode === GPU_OP_CREATE_RENDER_PIPELINE) {
        decoded = decodeGpuDescriptor(
          new Uint8Array(buf, GPU_COMMAND_DATA_OFFSET + cmd.a, cmd.b)
        )
      }
    })
    expect(decoded).toEqual(desc)
  })
})
