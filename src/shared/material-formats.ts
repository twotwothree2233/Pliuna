const textExtensions = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'log', 'html', 'htm', 'svg', 'xml', 'css', 'srt', 'vtt', 'tex', 'rst',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'sh', 'bash', 'zsh', 'ps1', 'sql', 'yaml', 'yml', 'toml', 'ini',
  'java', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'rb', 'php', 'lua', 'r'
])
const binaryExtensions = new Map([
  ['pdf', 'application/pdf'], ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'], ['webp', 'image/webp']
])
export const binaryPreviewLimit = 8 * 1024 * 1024
export const libraryPreviewLimit = 16 * 1024 * 1024
const mediaExtensions = new Map([
  ['mp3','audio/mpeg'], ['wav','audio/wav'], ['ogg','audio/ogg'], ['flac','audio/flac'], ['m4a','audio/mp4'],
  ['mp4','video/mp4'], ['webm','video/webm'], ['bmp','image/bmp'], ['avif','image/avif']
])
export function libraryPreviewType(name: string, mediaType: string) {
  if (mediaType.startsWith('text/') || mediaType === 'application/json') return 'text/plain'
  const mime = mediaExtensions.get(materialExtension(name))
  return mime && (mediaType === 'application/octet-stream' || mediaType === mime) ? mime : binaryPreviewType(name, mediaType)
}
export const binaryPreviewChunk = 192 * 1024
export const materialExtension = (name?: string) => name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? ''
export const isOfficeMaterial = (name: string) => ['docx', 'pptx', 'xlsx'].includes(materialExtension(name))
export const isTextMaterialName = (name: string) => textExtensions.has(materialExtension(name))
export function binaryPreviewType(name?: string, mediaType?: string) {
  const mime = binaryExtensions.get(materialExtension(name))
  return mime && (mediaType === 'application/octet-stream' || mediaType === mime) ? mime : undefined
}
