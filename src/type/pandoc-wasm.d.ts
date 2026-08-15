declare module 'pandoc-wasm' {
  export interface PandocResult { stdout: string; stderr: string; warnings: unknown[] }
  export function convert(options: Record<string, unknown>, stdin: string | null, files: Record<string, string | Blob>): Promise<PandocResult>
}
