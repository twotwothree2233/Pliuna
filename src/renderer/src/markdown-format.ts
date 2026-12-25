import { redo, undo } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { Command, EditorView } from '@codemirror/view'

const marks = { bold: '**', italic: '*', strike: '~~', code: '`', math: '$' }
const nodes = { bold: 'StrongEmphasis', italic: 'Emphasis', strike: 'Strikethrough', code: 'InlineCode', math: 'NoteMath' }
type Inline = keyof typeof marks

function replace(view: EditorView, from: number, to: number, insert: string, anchor: number, head = anchor) {
  view.dispatch({ changes: { from, to, insert }, selection: { anchor, head }, scrollIntoView: true, userEvent: 'input.format' })
  return true
}

function enclosing(state: EditorState, name: string) {
  const { from, to } = state.selection.main
  let node = syntaxTree(state).resolveInner(from, 1)
  while (node.parent) {
    if (node.name === name && node.to >= to) return node
    node = node.parent
  }
}

function inlineRange(state: EditorState, kind: Inline) {
  const { from, to } = state.selection.main
  const node = enclosing(state, nodes[kind])
  if (node) {
    const size = node.firstChild ? node.firstChild.to - node.from :
      /^(\\|\$\$)/.test(state.sliceDoc(node.from, node.from + 2)) ? 2 : 1
    return { start: node.from, end: node.to, size }
  }
  const mark = marks[kind]
  const start = from - mark.length
  const end = to + mark.length
  if (start >= 0 && state.sliceDoc(start, from) === mark && state.sliceDoc(to, end) === mark &&
    !(kind === 'italic' && (state.sliceDoc(Math.max(0, from - 2), from) === '**' || state.sliceDoc(to, to + 2) === '**'))) {
    return { start, end, size: mark.length }
  }
}

function inline(kind: Inline): Command {
  return view => {
    const { state } = view
    const { from, to, empty } = state.selection.main
    const range = inlineRange(state, kind)
    if (range) {
      const { start, end, size } = range
      if (empty && from === end - size && from > start + size) {
        view.dispatch({ selection: { anchor: end }, scrollIntoView: true })
        return true
      }
      const content = state.sliceDoc(start + size, end - size)
      const map = (pos: number) => Math.max(start, Math.min(start + content.length, pos - size))
      return replace(view, start, end, content, map(from), map(to))
    }
    const text = state.sliceDoc(from, to)
    const mark = marks[kind]
    const content = text.trim()
    const start = from + text.indexOf(content)
    const end = start + content.length
    return replace(view, start, end, mark + content + mark, start + mark.length, end + mark.length)
  }
}

const prefixes = { quote: '> ', bullet: '- ', ordered: '1. ' }
type Block = keyof typeof prefixes | number
function prefix(kind: Block, index = 0) {
  if (typeof kind === 'number') return kind ? '#'.repeat(kind) + ' ' : ''
  return kind === 'ordered' ? `${index + 1}. ` : prefixes[kind]
}
function currentPrefix(text: string) {
  return /^(#{1,6} |[>+*-] |\d+[.)] )/.exec(text)?.[0] ?? ''
}
function matches(text: string, kind: Block) {
  if (kind === 'ordered') return /^\d+[.)] /.test(text)
  if (kind === 'bullet') return /^[-+*] /.test(text)
  return currentPrefix(text) === prefix(kind)
}
function block(kind: Block): Command {
  return view => {
    const { doc, selection } = view.state
    const { from, to, empty } = selection.main
    const first = doc.lineAt(from)
    const last = doc.lineAt(empty ? to : to - 1)
    const lines = Array.from({ length: last.number - first.number + 1 }, (_, index) => doc.line(first.number + index))
    const remove = lines.every(line => matches(line.text, kind))
    const changes = view.state.changes(lines.map((line, index) => ({
      from: line.from, to: line.from + currentPrefix(line.text).length, insert: remove ? '' : prefix(kind, index)
    })))
    view.dispatch({ changes, selection: { anchor: changes.mapPos(from, 1), head: changes.mapPos(to, 1) }, scrollIntoView: true, userEvent: 'input.format' })
    return true
  }
}

const link: Command = view => {
  const { from, to, empty } = view.state.selection.main
  const text = view.state.sliceDoc(from, to)
  const url = /^https?:\/\/\S+$/.test(text)
  const insert = url ? `[](${text})` : `[${text}](https://)`
  const start = empty || url ? from + 1 : to + 3
  return replace(view, from, to, insert, start, empty || url ? start : start + 8)
}

const fence: Command = view => {
  const { state } = view
  const { from, to, empty } = state.selection.main
  const node = enclosing(state, 'FencedCode')
  if (node) {
    const start = state.doc.lineAt(node.from).to + 1
    const end = node.lastChild?.name === 'CodeMark' ? state.doc.lineAt(node.to).from - 1 : node.to
    const content = state.sliceDoc(start, Math.max(start, end))
    const map = (pos: number) => node.from + Math.max(0, Math.min(content.length, pos - start))
    return replace(view, node.from, node.to, content, map(from), map(to))
  }
  const start = state.doc.lineAt(from).from
  const end = state.doc.lineAt(empty ? to : to - 1).to
  const text = state.sliceDoc(start, end)
  let size = 3
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1)
  const marker = '`'.repeat(size)
  const offset = marker.length + 1
  return replace(view, start, end, `${marker}\n${text}\n${marker}`, from + offset, Math.min(to, end) + offset)
}

type Tool = { id: string; label: string; key: string; run: Command; active?(state: EditorState): boolean }
function spanTool(id: Inline, label: string, key: string): Tool {
  return { id, label, key, run: inline(id), active: state => !!inlineRange(state, id) }
}
function lineTool(kind: Block, label: string, key: string): Tool {
  return { id: typeof kind === 'number' ? `h${kind}` : kind, label, key, run: block(kind), active: state => matches(state.doc.lineAt(state.selection.main.from).text, kind) }
}

export const formatGroups: Tool[][] = [
  [lineTool(1, '一级标题', 'Mod-1'), lineTool(2, '二级标题', 'Mod-2'), lineTool(3, '三级标题', 'Mod-3')],
  [spanTool('bold', '加粗', 'Mod-b'), spanTool('italic', '斜体', 'Mod-i'), spanTool('strike', '删除线', 'Mod-Shift-x'), spanTool('code', '行内代码', 'Mod-Shift-e')],
  [lineTool('quote', '引用块', 'Mod-Shift-q'), lineTool('bullet', '无序列表', 'Mod-Shift-8'), lineTool('ordered', '有序列表', 'Mod-Shift-7')],
  [{ id: 'link', label: '插入链接', key: 'Mod-k', run: link }, spanTool('math', '行内公式', 'Mod-Shift-m'),
    { id: 'fence', label: '代码块', key: 'Mod-Shift-k', run: fence, active: state => !!enclosing(state, 'FencedCode') }],
  [{ id: 'undo', label: '撤销', key: 'Mod-z', run: undo }, { id: 'redo', label: '重做', key: 'Mod-Shift-z', run: redo }]
]

export const formatKeys = [
  ...formatGroups.flat(),
  ...[0, 4, 5, 6].map(level => ({ key: `Mod-${level}`, run: block(level) })),
  ...[0, 1, 2, 3, 4, 5, 6].map(level => ({ key: `Mod-Alt-${level}`, run: block(level) }))
].map(({ key, run }) => ({ key, run: (view: EditorView) => !view.state.readOnly && run(view), preventDefault: true }))
