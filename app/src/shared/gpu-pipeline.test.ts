import { describe, expect, it } from "vitest"
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_UNIFORM,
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
import type {
  GpuBindGroupDesc,
  GpuDrawPrimitivesDesc,
  GpuRenderPipelineDesc,
  GpuSamplerDesc,
} from "./gpu-pipeline.ts"
import type { GpuCommandDescriptor } from "./gpu-command.ts"
import { GpuPayloadArena } from "../host/d3d9/payload-arena.ts"

describe("gpu command ring D3D9 shim extensions", () => {
  it("round-trips shader/pipeline/sampler/bind-group/draw descriptors with arena payloads", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)
    const arena = new GpuPayloadArena(recorder)
    const shader = arena.write(new TextEncoder().encode("@vertex fn main() {}"))
    recorder.recordCreateShaderModule(11, shader.offset, shader.length, GPU_SPACE_ARENA)
    const pipeline: GpuRenderPipelineDesc = {
      vertex: { module: 11, entryPoint: "main" },
      fragment: { module: 11, entryPoint: "main" },
      vertexBuffers: [],
      colorTargets: [{ format: "canvas" }],
    }
    const pipelinePayload = arena.write(encodeGpuDescriptor(pipeline))
    recorder.recordCreateRenderPipeline(
      12,
      pipelinePayload.offset,
      pipelinePayload.length,
      GPU_SPACE_ARENA
    )
    const sampler: GpuSamplerDesc = { magFilter: "linear", minFilter: "linear" }
    const samplerPayload = arena.write(encodeGpuDescriptor(sampler))
    recorder.recordCreateSampler(13, samplerPayload.offset, samplerPayload.length, GPU_SPACE_ARENA)
    const bindGroup: GpuBindGroupDesc = {
      pipeline: 12,
      group: 0,
      entries: [{ binding: 0, kind: "buffer", handle: 5 }],
    }
    const bindPayload = arena.write(encodeGpuDescriptor(bindGroup))
    recorder.recordCreateBindGroup(14, bindPayload.offset, bindPayload.length, GPU_SPACE_ARENA)
    const draw: GpuDrawPrimitivesDesc = {
      pipeline: 12,
      vertexBuffers: [],
      bindGroups: [],
      draw: { kind: "non-indexed", vertexCount: 3 },
    }
    const drawPayload = arena.write(encodeGpuDescriptor(draw))
    recorder.recordDrawPrimitives(12, drawPayload.offset, drawPayload.length, GPU_SPACE_ARENA)

    expect(consumer.tail).toBe(5)
    const descriptors: Array<GpuCommandDescriptor> = []
    const payloads: Array<Uint8Array | undefined> = []
    consumer.drain((descriptor) => {
      descriptors.push({ ...descriptor })
      const dataOffset = 1024 + 256 * 64
      payloads.push(
        descriptor.b > 0
          ? new Uint8Array(buffer, dataOffset + descriptor.a, descriptor.b).slice()
          : undefined
      )
    })
    expect(descriptors.map((descriptor) => descriptor.opcode)).toEqual([
      GPU_OP_CREATE_SHADER_MODULE,
      GPU_OP_CREATE_RENDER_PIPELINE,
      GPU_OP_CREATE_SAMPLER,
      GPU_OP_CREATE_BIND_GROUP,
      GPU_OP_DRAW_PRIMITIVES,
    ])
    expect(new TextDecoder().decode(payloads[0])).toContain("@vertex fn main")
    expect(decodeGpuDescriptor<GpuRenderPipelineDesc>(payloads[1] ?? new Uint8Array())).toEqual(
      pipeline
    )
    expect(decodeGpuDescriptor<GpuSamplerDesc>(payloads[2] ?? new Uint8Array())).toEqual(sampler)
    expect(decodeGpuDescriptor<GpuBindGroupDesc>(payloads[3] ?? new Uint8Array())).toEqual(
      bindGroup
    )
    expect(decodeGpuDescriptor<GpuDrawPrimitivesDesc>(payloads[4] ?? new Uint8Array())).toEqual(
      draw
    )
    expect(consumer.head).toBe(consumer.tail)
  })

  it("extended CREATE_TEXTURE carries mipLevels and keeps 0/1 format codes", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)
    recorder.recordCreateTexture(1, 8, 4, 1, 3)
    recorder.recordCreateTexture(2, 8, 4)
    const first = consumer.peek()
    expect(first).toMatchObject({ opcode: 5, handle: 1, a: 8, b: 4, c: 1, d: 3 })
    consumer.release()
    const second = consumer.peek()
    expect(second).toMatchObject({ opcode: 5, handle: 2, a: 8, b: 4, c: 0, d: 1 })
    consumer.release()
  })

  it("reclaims arena payload blocks after the consumer advances head", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)
    const arena = new GpuPayloadArena(recorder)
    const first = arena.write(new Uint8Array(64).fill(1))
    recorder.recordWriteBuffer(1, 0, first.offset, first.length, GPU_SPACE_ARENA)
    const second = arena.reserve(64)
    expect(second.offset).toBe(first.offset + 64)
    arena.write(new Uint8Array(0))
    // The second reservation belongs to the next command; consume the first and reuse its block.
    consumer.drain(() => {})
    recorder.recordCreateBuffer(2, 64, GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST)
    // consume the record that owns "second" allocation
    consumer.drain(() => {})
    const reused = arena.reserve(32)
    expect(reused.offset).toBe(first.offset)
    // Clean up the record referencing the reused reservation.
    recorder.recordCreateBuffer(3, 32, GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST)
    consumer.drain(() => {})
    expect(consumer.head).toBe(consumer.tail)
  })

  it("supports wasm-memory space descriptors for shader/pipeline payloads", () => {
    const buffer = createGpuCommandBuffer()
    const recorder = new GpuCommandRecorder(buffer)
    const consumer = new GpuCommandRingConsumer(buffer)
    recorder.recordCreateShaderModule(1, 0x10_00, 128, GPU_SPACE_WASM_MEMORY)
    expect(consumer.peek()).toMatchObject({ opcode: 13, handle: 1, a: 0x10_00, b: 128, c: 1 })
  })
})
