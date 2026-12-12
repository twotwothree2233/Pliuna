declare module 'legacy-trellis-runtime' {
  type Store = import('../../../src/runtime/store').RuntimeStore
  export const RuntimeStore: new (directory: string) => Store & {
    start(task: string, text: string, model: string, attachments: unknown[]): string
    modelTool(task: string, run: string, input: unknown): unknown
  }
}
