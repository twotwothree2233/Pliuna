import { renderContentMarkup, renderInlineContentMarkup as inline } from '../../shared/formatted-content'
import type { LearningBlock, LearningFragmentRef } from '../../shared/learning-presentation'
import { ContractError } from '../../shared/validation'
import type { ExportCitation } from '../exports/static-document'

type Prediction = Extract<LearningBlock, { kind: 'prediction' }>
export type ExportLearningBody = Exclude<LearningBlock, { kind: 'prediction' | 'exercise' }>
  | Omit<Extract<LearningBlock, { kind: 'exercise' }>, 'rubric' | 'solution' | 'correct_choice'>
  | (Omit<Prediction, 'choices'> & { choices: { label: string }[] })

export type ExportLearningImage = { id: string; mime: 'image/png' | 'image/jpeg' }
export type ReadableExportBlock = { id: string; title?: string; body: ExportLearningBody; citations: ExportCitation[];
  image?: ExportLearningImage; image_omission?: 'LEARNING_IMAGE_OMITTED' | 'LEARNING_IMAGE_FORMAT_UNSUPPORTED' | 'LEARNING_IMAGE_SIZE_LIMIT' }
export type ExportPracticeQuestion = { body: Extract<ExportLearningBody, { kind: 'exercise' }>; citations: ExportCitation[] }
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
const list = (values: string[], ordered = false, render: (value: string) => string = inline) => {
  const tag = ordered ? 'ol' : 'ul'
  return `<${tag}>${values.map(value => `<li>${render(value)}</li>`).join('')}</${tag}>`
}

export function renderPracticeQuestion({ body, citations }: ExportPracticeQuestion): string {
  return `<section><h3>${inline(body.label)}</h3>${renderContentMarkup(body.question, { sources: citations, staticSources: true }, true)}${body.choices ? list(body.choices, true) : ''}</section>`
}

export function* renderLearningExport(material: ExportLearningMaterial, imageUrl: (image: ExportLearningImage) => string,
  issue: (code: string, block?: string) => void) {
  yield `<article class="export-learning-material"><h2>${inline(material.title)}</h2>`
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
    if (block.title) yield `<h3>${inline(block.title)}</h3>`
    const label = data.kind === 'markdown' ? '' : inline(data.label)
    switch (data.kind) {
      case 'markdown':
        yield data.expand_label ? `<details><summary>${inline(data.expand_label)}</summary>${markup(data.text)}</details>` : markup(data.text)
        break
      case 'table':
        yield `<div class="formatted-content-scroll"><table><caption>${label}</caption><thead><tr>${data.columns.map(value => `<th scope="col">${inline(value)}</th>`).join('')}</tr></thead><tbody>${data.rows.map(row => `<tr>${row.map(value => `<td>${inline(value)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${markup(data.fallback)}`
        break
      case 'exercise':
        yield renderPracticeQuestion({ body: data, citations: block.citations })
        break
      case 'prediction':
        yield `<section><h3>${label}</h3>${markup(data.fallback)}${list(data.choices.map(item => item.label), true)}</section>`
        break
      case 'groups': {
        const groups = (values: typeof data.inside) => list(values.map(item => `${item.label}：${item.count}`))
        const total = data.inside.reduce((sum, item) => sum + item.count, 0)
        yield `<figure><figcaption>${label}</figcaption><p>${inline(data.conditioning)}（${total}）</p>${groups(data.inside)}${data.outside.length ? `<p>条件之外</p>${groups(data.outside)}` : ''}${markup(`${data.fallback}\n\n$\\frac{${data.favorable}}{${total}}$`)}</figure>`
        break
      }
      case 'steps':
        yield `<figure><figcaption>${label}</figcaption>${markup(data.fallback)}<ol>${data.steps.map(step => `<li>${markup(step)}</li>`).join('')}</ol></figure>`
        break
      case 'vector_transform':
        yield `<figure><figcaption>${label}</figcaption>${markup(data.fallback)}<p>A = ${JSON.stringify(data.matrix)}，v = (${data.vector.join(', ')})</p></figure>`
        break
      case 'frames':
        yield `<figure><figcaption>${label} · 逐帧说明</figcaption>${markup(data.fallback)}<ol>${data.frames.map(item => `<li><strong>${inline(item.label)}</strong>${markup(item.description)}</li>`).join('')}</ol></figure>`
        break
      case 'image':
      case 'audio': {
        let embedded = '', omission = block.image_omission
        if (block.image) {
          try { embedded = `<img src="${escape(imageUrl(block.image))}" alt="${escape(data.label)}">` }
          catch (error) {
            if (!(error instanceof ContractError) || !['RESOURCE_MISSING', 'RESOURCE_CORRUPT', 'UNSUPPORTED_IMAGE', 'IMAGE_DIMENSION_LIMIT'].includes(error.code)) throw error
            omission = 'LEARNING_IMAGE_OMITTED'
          }
        }
        if (omission) issue(omission, block.id)
        const reason = omission === 'LEARNING_IMAGE_FORMAT_UNSUPPORTED' ? '离线导出不支持原图格式。'
          : omission === 'LEARNING_IMAGE_SIZE_LIMIT' ? '原图超过离线单图大小上限。' : omission ? '原图不可用。' : ''
        yield `<figure><figcaption>${label}</figcaption>${embedded}${!embedded ? `<p${omission ? ' class="omitted"' : ''}>${reason}以下为文字替代。</p>` : ''}${markup(data.fallback)}${data.caption ? markup(data.caption) : ''}</figure>`
        break
      }
    }
  }
  if (evidence.size) yield `<footer><h3>来源证据</h3>${list([...evidence], false, escape)}</footer>`
  yield '</article>'
}
