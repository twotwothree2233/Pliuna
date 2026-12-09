import { renderContentMarkup } from '../../shared/formatted-content'
import type { LearningBlock, LearningFragmentRef } from '../../shared/learning-presentation'
import { ContractError } from '../../shared/validation'
import type { ExportCitation } from '../static-export'

type Prediction = Extract<LearningBlock, { kind: 'prediction' }>
export type ExportLearningBody = Exclude<LearningBlock, { kind: 'prediction' | 'exercise' }>
  | Omit<Extract<LearningBlock, { kind: 'exercise' }>, 'rubric' | 'solution'>
  | (Omit<Prediction, 'choices'> & { choices: { label: string }[] })

export type ExportLearningImage = { id: string; mime: 'image/png' | 'image/jpeg' }
export type ReadableExportBlock = { id: string; title?: string; body: ExportLearningBody; citations: ExportCitation[];
  image?: ExportLearningImage; missing_image?: true }
type ExportLearningBlock = ReadableExportBlock
  | { id: string; body?: never }

export interface ExportLearningMaterial extends LearningFragmentRef {
  title: string
  publication_pending: boolean
  blocks: ExportLearningBlock[]
}

export interface ExportMaterialBinding extends LearningFragmentRef {
  omitted_block_ids: string[]
  image_ids: string[]
}

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const list = (values: string[], ordered = false) => {
  const tag = ordered ? 'ol' : 'ul'
  return `<${tag}>${values.map(value => `<li>${escape(value)}</li>`).join('')}</${tag}>`
}

export function* renderLearningExport(material: ExportLearningMaterial, imageUrl: (image: ExportLearningImage) => string,
  issue: (code: string, block?: string) => void) {
  yield `<article class="export-learning-material"><h2>${escape(material.title)}</h2>`
  if (material.publication_pending) {
    issue('LEARNING_PUBLICATION_PARTIAL')
    yield '<p class="omitted">此版本发布时还有章节未完成。</p>'
  }
  const evidence = new Set<string>()
  for (const block of material.blocks) {
    const data = block.body
    if (!data) {
      issue('LEARNING_BLOCK_UNAVAILABLE', block.id)
      yield '<p class="omitted">此处未导出：段落的来源已不可用。</p>'
      continue
    }
    const markup = (value: string) => renderContentMarkup(value, { sources: block.citations, staticSources: true }, true)
    for (const ref of block.citations) evidence.add(`${ref.label}${ref.page === undefined ? '' : ` · 第 ${ref.page} 页`} · 字节 ${ref.start}–${ref.end}`)
    if (block.title) yield `<h3>${escape(block.title)}</h3>`
    switch (data.kind) {
      case 'markdown':
        yield data.expand_label ? `<details><summary>${escape(data.expand_label)}</summary>${markup(data.text)}</details>` : markup(data.text)
        break
      case 'table':
        yield `<div class="formatted-content-scroll"><table><caption>${escape(data.label)}</caption><thead><tr>${data.columns.map(value => `<th scope="col">${escape(value)}</th>`).join('')}</tr></thead><tbody>${data.rows.map(row => `<tr>${row.map(value => `<td>${escape(value)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${markup(data.fallback)}`
        break
      case 'exercise':
      case 'prediction':
        yield `<section><h3>${escape(data.label)}</h3>${markup(data.kind === 'exercise' ? data.question : data.fallback)}${data.choices ? list(data.choices.map(item => typeof item === 'string' ? item : item.label), true) : ''}</section>`
        break
      case 'groups': {
        const groups = (values: typeof data.inside) => list(values.map(item => `${item.label}：${item.count}`))
        const total = data.inside.reduce((sum, item) => sum + item.count, 0)
        yield `<figure><figcaption>${escape(data.label)}</figcaption><p>${escape(data.conditioning)}（${total}）</p>${groups(data.inside)}${data.outside.length ? `<p>条件之外</p>${groups(data.outside)}` : ''}${markup(`${data.fallback}\n\n$\\frac{${data.favorable}}{${total}}$`)}</figure>`
        break
      }
      case 'frames':
        yield `<figure><figcaption>${escape(data.label)} · 逐帧说明</figcaption>${markup(data.fallback)}<ol>${data.frames.map(item => `<li><strong>${escape(item.label)}</strong>${markup(item.description)}</li>`).join('')}</ol></figure>`
        break
      case 'image':
      case 'audio': {
        let embedded = '', missing = block.missing_image === true
        if (block.image) {
          try { embedded = `<img src="${escape(imageUrl(block.image))}" alt="${escape(data.label)}">` }
          catch (error) {
            if (!(error instanceof ContractError) || !['RESOURCE_MISSING', 'RESOURCE_CORRUPT', 'UNSUPPORTED_IMAGE', 'IMAGE_DIMENSION_LIMIT'].includes(error.code)) throw error
            missing = true
          }
        }
        if (missing) issue('LEARNING_IMAGE_OMITTED', block.id)
        yield `<figure><figcaption>${escape(data.label)}</figcaption>${embedded}${!embedded ? `<p${missing ? ' class="omitted"' : ''}>${missing ? '原图不可用。' : ''}以下为文字替代。</p>` : ''}${markup(data.fallback)}${data.caption ? markup(data.caption) : ''}</figure>`
        break
      }
    }
  }
  if (evidence.size) yield `<footer><h3>来源证据</h3>${list([...evidence])}</footer>`
  yield '</article>'
}
