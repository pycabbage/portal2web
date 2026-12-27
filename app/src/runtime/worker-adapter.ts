export interface WorkerPort {
  postMessage(message: unknown): void
  onMessage(handler: (message: unknown) => void): void
  onError?(handler: (error: unknown) => void): void
  close?(): void
}

export interface WorkerConnection {
  readonly port: WorkerPort
  terminate(): void | Promise<number | void>
}

export interface WorkerAdapter {
  createWorker(
    script: string | URL,
    options?: { readonly name?: string }
  ): WorkerConnection
}
