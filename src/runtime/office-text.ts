import { DOMParser, type Document, type Element } from '@xmldom/xmldom'
import { fromBuffer, type Entry } from 'yauzl'

const invalid = () => new Error('无法读取 Office 文档，请检查格式或移除密码。')
const tooLarge = () => new Error('文档内容过多，请拆分后重试。')
const parts: Record<string, RegExp> = {
  docx: /^word\/document\.xml$/,
  pptx: /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/,
  xlsx: /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/
}

function readParts(body: Buffer, pattern: RegExp, signal: AbortSignal) {
  return new Promise<Map<string, string>>((resolve, reject) => {
    fromBuffer(body, { lazyEntries: true }, (error, archive) => {
      if (error) return reject(invalid())
      const files = new Map<string, string>()
      let remaining = 8 * 1024 * 1024
      const stop = (reason: Error) => { archive.close(); reject(reason) }
      if (archive.entryCount > 4096) return stop(tooLarge())
      archive.on('error', () => stop(invalid()))
      archive.on('end', () => { archive.close(); resolve(files) })
      archive.on('entry', (entry: Entry) => {
        if (signal.aborted) return stop(invalid())
        if (!pattern.test(entry.fileName)) return archive.readEntry()
        if (entry.isEncrypted() || files.has(entry.fileName)) return stop(invalid())
        if (entry.uncompressedSize > remaining || files.size >= 203) return stop(tooLarge())
        archive.openReadStream(entry, (failure, stream) => {
          if (failure) return stop(invalid())
          const chunks: Buffer[] = []
          stream.on('error', () => stop(invalid()))
          stream.on('data', (chunk: Buffer) => {
            remaining -= chunk.length
            if (remaining < 0 || signal.aborted) { stream.destroy(); return stop(tooLarge()) }
            chunks.push(chunk)
          })
          stream.on('end', () => {
            files.set(entry.fileName, Buffer.concat(chunks).toString('utf8'))
            archive.readEntry()
          })
        })
      })
      archive.readEntry()
    })
  })
}

function xml(text?: string) {
  if (!text || /<!DOCTYPE|<!ENTITY/i.test(text)) throw invalid()
  if (text.split('<', 100001).length > 100000) throw tooLarge()
  return new DOMParser({ onError: () => { throw invalid() } }).parseFromString(text, 'application/xml')
}
const all = (root: Document | Element, tag: string) => Array.from(root.getElementsByTagNameNS('*', tag))
const content = (node: Element) => all(node, 't').map(run => run.textContent).join('')
const paragraphs = (document: Document) => all(document, 'p').map(content).join('\n')

function sheetText(document: Document, shared: string[]) {
  let remaining = 4 * 1024 * 1024
  return all(document, 'row').map(row => {
    const cells: string[] = []
    for (const cell of all(row, 'c')) {
      const letters = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0]
      const column = letters ? Array.from(letters).reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0) - 1 : cells.length
      if (column >= 256) throw tooLarge()
      const type = cell.getAttribute('t'), value = all(cell, 'v')[0]?.textContent ?? ''
      const text = type === 's' ? shared[Number(value)] : type === 'inlineStr' ? content(cell) : value
      if (text === undefined) throw invalid()
      remaining -= text.length + 1
      if (remaining < 0) throw tooLarge()
      cells[column] = text.replace(/[\t\r\n]+/g, ' ')
    }
    return cells.join('\t')
  }).join('\n')
}

export async function officeText(body: Buffer, extension: string, signal: AbortSignal) {
  const files = await readParts(body, parts[extension]!, signal)
  if (extension === 'docx') return [paragraphs(xml(files.get('word/document.xml')))]
  const slides = extension === 'pptx'
  const folder = slides ? 'ppt' : 'xl', manifest = slides ? 'presentation.xml' : 'workbook.xml'
  const document = xml(files.get(`${folder}/${manifest}`))
  const links = xml(files.get(`${folder}/_rels/${manifest}.rels`))
  const targets = new Map(all(links, 'Relationship').map(link => [link.getAttribute('Id'), link.getAttribute('Target')]))
  const strings = files.get('xl/sharedStrings.xml')
  const shared = strings ? all(xml(strings), 'si').map(content) : []
  const pages = all(document, slides ? 'sldId' : 'sheet')
  if (!pages.length || pages.length > 200) throw invalid()
  let remaining = 4 * 1024 * 1024
  return pages.map(page => {
    const target = targets.get(page.getAttribute('r:id'))
    if (!target) throw invalid()
    const path = target.startsWith('/') ? target.slice(1) : `${folder}/${target}`
    const part = xml(files.get(path))
    files.delete(path)
    const text = slides ? paragraphs(part) : `${page.getAttribute('name') ?? ''}\n${sheetText(part, shared)}`
    remaining -= text.length
    if (remaining < 0) throw tooLarge()
    return text
  })
}
