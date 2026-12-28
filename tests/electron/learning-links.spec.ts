import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { pdfFixture } from '../helpers/pdf-fixture'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { frame, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'

const executablePath: string = createRequire(import.meta.url)('electron')
for (const transport of ['desktop', 'web']) test(`interactive references: ${transport}`, async ({}, info) => {
  test.setTimeout(60000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-links-'))
  const paragraph = '非零特征向量经过变换后仍在原来的直线上。'
  const markdown = transport === 'web'
  const name = markdown ? '线性代数笔记-特征值与特征向量的几何意义及计算方法-矩阵变换与应用完整版.md' : '线性代数笔记'
  const second = markdown ? '1 & 0 \\\\' : '方向是否反转取决于特征值的符号。'
  const code = 'import numpy as np\n\n# 计算回报\ndef compute_return(rewards, gamma):\n    return sum(reward * gamma ** step for step, reward in enumerate(rewards))'
  const example = markdown ? `$$\nA=\\begin{matrix}\n${second}\n0 & 1\n\\end{matrix}\n$$\n\n\`\`\`python\n${code}\n\`\`\`` : `\n${second}`
  const selectedPassage = '考察方向保持不变的向量。\n选取非零向量。\n观察变换后的方向。\n区分方向和长度。\n再看这个方向。'
  const perspectives: string[] = []
  let finishExplanation: (() => void) | undefined
  let advanceExplanation: (() => void) | undefined
  const regenerated = ['```markdown', '## 几何直觉', '方向由 $$x^2$$ 决定。', '', '|向量|方向|', '|---|---|', '|非零|不变|', ''].join('\n')
  const prompt = markdown ? '这里的方向是指什么？' : '请解释这段讲义。'
  let cardInput: string | undefined, agentInput: string | undefined, passage: unknown, otherPassage: unknown, contextRead: string | undefined, otherRead: string | undefined
  const upstream = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    expect(body).toMatchObject({ model:'links', max_tokens:1800, thinking:{ type:'enabled' }, reasoning_effort:markdown ? 'high' : 'low' })
    const last = body.messages.at(-1)
    if (body.messages[0]?.content?.startsWith('Generate exactly 3 distinct study flashcards')) {
      cardInput = JSON.parse(last.content).source
      return textStream(response, JSON.stringify([
        { front: '选取什么向量？', back: '非零向量。' }, { front: '观察什么？', back: '变换后的方向。' }, { front: '区分什么？', back: '方向和长度。' }
      ]))
    }
    const prep = body.messages.find((message: { content?: string }) => message.content?.startsWith('{"learning_target"'))?.content
    if (prep && JSON.parse(prep).learning_target === 'representation') {
      expect(body.tools).toBeUndefined()
      expect(body.stream).toBe(true)
      perspectives.push(JSON.parse(prep).paragraph)
      if (perspectives.length === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(frame({ role: 'assistant', content: '把变换想象成' }))
        advanceExplanation = () => response.write(frame({ content: '沿直线' }))
        finishExplanation = () => response.end(frame({ content: '拉伸。' }) + frame({}, 'stop') + 'data: [DONE]\n\n')
        return
      }
      if (perspectives.length === 2) {
        const chunks = [
          '\n同一动作连续观测 2、4、3 的更新轨迹\n\n|阶段|观测奖励 $r$|更新后 $N(a)$|误差 $r-Q_{\\text{旧}}$|步长 $1/N(a)$|更新后 $Q(a)$|\n|---|---|---|---|---|---|\n',
          '|初始|—|0|—|—|0|\n|第 1 次|2|1|2|1|2|\n',
          '|第 2 次|4|2|2|$1/2$|3|\n|第 3 次|3|3|0|',
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(frame({ role: 'assistant', content: regenerated }))
        advanceExplanation = () => response.write(frame({ content: chunks.shift() }))
        finishExplanation = () => response.end(frame({ content: '$1/3$|3|\n```' }) + frame({}, 'stop') + 'data: [DONE]\n\n')
        return
      }
      return textStream(response, '把变换想象成沿直线拉伸。')
    }
    const question = body.messages.find((message: { role: string; content?: string }) => message.role === 'user' && message.content === prompt)
    if (question) {
      agentInput = question.content
      const context = body.messages.find((message: {content?: string}) => message.content?.startsWith('{"delivery_context"'))
      const delivery = JSON.parse(context?.content ?? '{}').delivery_context
      const selected = delivery?.selected_passages?.[0] ?? delivery?.selected_passage
      passage = selected
      otherPassage = delivery?.selected_passages?.[1]
      if (last.tool_call_id === 'read-other') otherRead = last.content
      else if (last.tool_call_id === 'read-context') {
        contextRead = last.content
        if (otherPassage) return toolStream(response, 'content_read', delivery.selected_passages[1].content_read[0], '', 'read-other')
      }
      else if (selected?.content_read?.length) return toolStream(response, 'content_read', selected.content_read[0], '', 'read-context')
      return textStream(response, '这五段讨论了变换前后的向量方向。')
    }
    if (last.role !== 'tool') return toolStream(response, 'list_request_materials', {}, '', 'list')
    if (last.tool_call_id === 'list') {
      const items = JSON.parse(last.content).data.items as {display_name:string; material_key:string}[]
      return toolStream(response, 'read_request_material', { material_key: items.find(item => item.display_name === name)!.material_key }, '', 'read')
    }
    if (last.tool_call_id !== 'read') return textStream(response, '')
    const citations = Object.entries(JSON.parse(last.content).data.passage_citations)
    const key = citations.find(([, text]) => text === paragraph)![0].slice(2,-2)
    const other = citations.filter(([, text]) => text === second).at(-1)![0]
    const codeCitation = citations.find(([, text]) => text === 'import numpy as np')?.[0]
    return toolStream(response, 'publish_learning_material', { title: '特征向量实验', blocks: [
      { kind: 'markdown', text: `## 特征方向\n\n考察方向保持不变的向量。[[${key}]][[${key}]]\n\n- 选取非零向量。\n- 观察变换后的方向。\n\n> 区分方向和长度。\n\n再看这个方向。${other}` },
      { kind: 'steps', label: '逐步推导', steps: ['写出特征方程', '代入矩阵求根'], fallback: '解特征方程', source_keys: [key] },
      { kind: 'vector_transform', label: '线性变换', fallback: '观察方向', matrix: [[2,1],[1,2]], vector: [1,0.3], range: 3 },
      ...(codeCitation ? [{ kind: 'markdown', text: `计算示例${codeCitation}` }] : []),
      { kind: 'table', label: '方向对照', columns: ['特征值', '方向'], rows: [['**正数**', '不变'], ['负数', '反转']], fallback: '查看方向变化。' },
      { kind: 'markdown', text: '比较两种情况。\n\n估计期望奖励采用增量式更新：$Q_t(a)=R_t$，比较不同动作的价值。\n\n$$\nQ_{t+1}(a)=Q_t(a)+\\frac{1}{N_t(a)}[r_t-Q_t(a)]\n$$' },
      { kind: 'markdown', text: '重复更新，观察估计值的变化。\n\n记录最终结果。' },
      { kind: 'markdown', text: `$$\nJ(\\theta)=E[R]\n$$\n\n${other}\n\n选择 $a_t$ 作为动作。\n${other}` },
      { kind: 'markdown', text: '$$V(s)=R$$', source_keys: [other.slice(2,-2)] }
    ] })
  })
  const app = await electron.launch({ executablePath, args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0'
  } })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    const configured = await page.evaluate(({base_url,markdown}) => window.pliuna.request({ type: 'model.configure', configuration: {
      id: 'links', base_url, wire_model_id: 'links', compatibility_profile: 'chat-max-tokens', context_tokens: 48000, max_output_tokens: 1800, thinking_mode: markdown ? 'high' : 'low'
    }, api_key: 'isolated', confirm_memory_only: true }), {base_url:upstream.url,markdown})
    expect(configured.ok).toBe(true)
    await page.reload()
    const button = (name:string) => page.getByRole('button', { name, exact:true })
    await button('创建第一个任务').click()
    await page.getByLabel('任务名称').fill('线性代数')
    await button('创建任务').click()
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资料' }).click()
    await button('粘贴文本').click()
    await page.getByLabel('材料名称').fill(name)
    const context = `第一章 🧭\n\n${paragraph}\n`
    const repeated = `${second}\n\n${'这是前面的例子。\n\n'.repeat(26)}`
    await page.getByLabel('添加为材料的文本').fill(context + (markdown ? example : repeated + example) + '\n\n这是后面的例子。')
    await button('将文本保存为材料').click()
    const resource = page.getByRole('group', { name, exact: true })
    await expect(resource).toContainText('取消绑定')
    await resource.click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: '取消绑定' })).toBeEnabled()
    await page.getByRole('menuitem', { name: '预览' }).click()
    await expect(page.getByRole('dialog', { name: '资料详情' })).toContainText(paragraph)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: '资料详情' })).toHaveCount(0)
    await expect(page.locator('.dialog-exiting')).toHaveCount(0)
    if (transport === 'desktop') {
      const file = join(directory, '教材.pdf')
      await writeFile(file, pdfFixture(['Chapter One','Chapter Two']))
      await page.evaluate(() => {
        const input = document.createElement('input')
        input.type = 'file'; input.id = 'drop-test'; document.body.append(input)
      })
      await page.locator('#drop-test').setInputFiles(file)
      await page.evaluate(() => {
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(document.querySelector<HTMLInputElement>('#drop-test')!.files![0]!)
        window.dispatchEvent(new DragEvent('drop',{ dataTransfer, cancelable:true }))
        document.getElementById('drop-test')!.remove()
      })
      await expect(page.getByRole('group',{name:'教材.pdf'})).toContainText('取消绑定')
    }
    await page.locator('#message').fill('讲解特征向量')
    await button('发送消息').click()
    await page.locator('.agent').getByRole('button', { name: '特征向量实验', exact:true }).click()
    await page.locator('.agent-message[data-author=user]').first().click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: '编辑后重发' })).toBeVisible()
    await page.keyboard.press('Escape')
    const paragraphs = page.locator('.material-document [data-learning-block="block-1"] [data-annotation-body] > p')
    await expect(paragraphs).toHaveCount(2)
    await expect(paragraphs.first().locator('[data-learning-source]')).toHaveCount(1)
    await expect(paragraphs.last().locator('[data-learning-source]')).toHaveCount(1)
    await paragraphs.first().click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: '讲这段' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /^(追问这段|补充解释|出处说明)$/ })).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: '换个角度讲' })).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: /^(跳到小节|复制本节链接|风格|颜色)$/ })).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: '专注模式' })).toBeVisible()
    const blockActions = await page.getByRole('menuitem').allTextContents()
    await page.keyboard.press('Escape')
    if (markdown) await page.locator('#message').fill(prompt)
    const points = await paragraphs.evaluateAll(nodes => nodes.map(node => {
      const range = document.createRange()
      range.selectNodeContents(node.firstChild!)
      const rect = range.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }))
    for (const direction of [points, [...points].reverse()]) {
      const start = direction[0]!, end = direction[1]!
      await page.mouse.move(start.x, start.y)
      await page.mouse.down({ button: 'right' })
      await page.mouse.move(end.x, end.y, { steps: 8 })
      await expect(page.getByRole('menu')).toHaveCount(0)
      await expect(page.locator('.cm-block-selected')).toHaveCount(1)
      if (direction === points) await page.screenshot({ path: info.outputPath('block-selection.png'), animations: 'disabled' })
      expect(await page.evaluate(() => document.getSelection()?.toString())).toBe('')
      await page.mouse.up({ button: 'right' })
      await expect(page.getByRole('menu', { name: '已选中 5 段' })).toBeVisible()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(blockActions)
      await expect(page.getByRole('group', { name: '划词工具栏' })).toHaveCount(0)
      await expect(page.locator('.cm-block-selected')).toHaveCount(1)
      if (direction === points) {
        await page.getByRole('menuitem', { name: '制卡', exact: true }).click()
        await expect.poll(() => cardInput).toBe(selectedPassage)
        const dialog = page.getByRole('dialog', { name: '模型制卡审批' })
        await expect(dialog.getByRole('checkbox')).toHaveCount(3)
        await dialog.getByLabel('关闭弹窗').click()
      } else {
        await page.getByRole('menuitem', { name: '引用', exact: true }).click()
        await expect(page.locator('#message')).toHaveValue(markdown ? prompt : '')
        const reference = page.getByRole('group', { name: '讲义选段' })
        await expect(reference).toContainText('已选中 5 段 · 特征向量实验')
        await expect(reference.locator('span')).toHaveText(selectedPassage)
        if (markdown) {
          const other = page.locator('.material-document [data-learning-block="block-4"] p').first()
          for (let count = 0; count < 2; count++) {
            await other.click({ button: 'right' })
            await page.getByRole('menuitem', { name: '引用', exact: true }).click()
            await expect(reference).toHaveCount(2)
          }
          await expect(reference.last()).toContainText('计算示例')
          expect(await page.locator('.passage-list').evaluate(list => list.clientHeight)).toBeLessThanOrEqual(40)
          await reference.first().locator('.passage-chip').click()
          const preview = reference.first().locator('.passage-preview')
          await expect(preview).toBeVisible()
          await expect(preview).toContainText(selectedPassage)
          await page.keyboard.press('Escape')
          await expect(preview).toBeHidden()
          await reference.last().getByRole('button', {name:'取消关联'}).click()
          await expect(reference).toHaveCount(1)
          await expect(reference.locator('span')).toHaveText(selectedPassage)
          await other.click({ button: 'right' })
          await page.getByRole('menuitem', { name: '引用', exact: true }).click()
          await expect(page.locator('#message')).toHaveValue(prompt)
        }
        await page.screenshot({path:info.outputPath('passage.png')})
        await button('发送消息').click()
        await expect.poll(() => agentInput).toBe(prompt)
        expect(passage).toMatchObject({ title:'特征向量实验', quote:selectedPassage, prefix:expect.stringContaining('特征方向'),
          document_id:expect.any(String), version:expect.any(String), start:{block_id:'block-1',offset:5}, end:{block_id:'block-1',offset:5+selectedPassage.length} })
        await expect(page.locator('.agent')).toContainText('这五段讨论了变换前后的向量方向。')
        expect(contextRead).toContain('特征方向')
        await expect(reference).toHaveCount(0)
        const sent = page.locator('.agent-message .passage-list')
        await expect(sent.locator('.passage-chip span').first()).toHaveText(selectedPassage)
        expect(await sent.evaluate(list => list.clientHeight)).toBeLessThanOrEqual(40)
        await page.screenshot({path:info.outputPath('sent-passages.png')})
        if (markdown) {
          await expect(sent.locator('.passage-chip span').last()).toHaveText('计算示例')
          expect(otherPassage).toMatchObject({index:2, quote:'计算示例', start:{block_id:'block-4',offset:0}})
          expect(otherRead).toContain('计算示例')
          await button('讲义选段 2').click()
          await expect.poll(() => page.evaluate(() => Array.from(CSS.highlights.get('study-focus') ?? [], range => range.toString()).join(''))).toBe('计算示例')
        }
        await button(markdown ? '讲义选段 1' : '讲义选段').click()
        await expect.poll(() => page.evaluate(() => CSS.highlights.get('study-focus')?.size ?? 0)).toBeGreaterThan(1)
      }
      await expect(page.locator('.cm-block-selected')).toHaveCount(0)
    }
    await page.mouse.move(points[0]!.x, points[0]!.y)
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(points[1]!.x, points[1]!.y, { steps: 4 })
    await page.keyboard.press('Escape')
    await page.mouse.up({ button: 'right' })
    await expect(page.getByRole('menu')).toHaveCount(0)
    expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true)
    const link = await page.locator('.material-document [data-learning-section]').first().evaluate(heading => {
      const block = heading.closest<HTMLElement>('[data-learning-block]')!
      const task = block.id.split(':')[1]
      if (!task) throw new Error('Missing task in lesson anchor')
      return '#lesson?' + new URLSearchParams({
        task, document: heading.closest<HTMLElement>('.material-document')!.dataset.materialId!,
        block: block.dataset.learningBlock!, section: heading.dataset.learningSection!
      })
    })
    const selected = await paragraphs.first().evaluate(node => {
      const range = document.createRange()
      range.setStart(node.firstChild!, 0); range.setEnd(node.firstChild!, 4)
      document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range)
      const rect = range.getBoundingClientRect()
      return { left: rect.left + 5, top: rect.top + rect.height / 2 }
    })
    await expect(page.getByRole('group', { name: '划词工具栏' })).toBeVisible()
    await page.mouse.click(selected.left, selected.top, { button: 'right' })
    await expect(page.getByRole('menuitem', { name: '引用', exact: true })).toBeVisible()
    expect(await page.getByRole('menuitem').allTextContents()).toEqual(blockActions)
    await expect(page.getByRole('group', { name: '划词工具栏' })).toHaveCount(0)
    await expect(page.locator('.cm-color')).toHaveCount(4)
    await page.screenshot({ path: info.outputPath('selection-menu.png'), animations: 'disabled' })
    await page.getByRole('menuitem', { name: '已理解' }).click()
    await expect.poll(() => page.evaluate(() => Array.from(CSS.highlights.get('study-g') ?? [], range => range.toString()).join(''))).toBe(selectedPassage.slice(0, 4))
    await expect(paragraphs.first()).not.toHaveClass(/study-ink-g/)
    await page.mouse.click(selected.left, selected.top, { button: 'right' })
    await expect(page.getByRole('menuitem', { name: '移除高亮' })).toBeVisible()
    await page.keyboard.press('Escape')
    const citation = paragraphs.first().locator('[data-learning-source]')
    await expect(citation).toContainText('第 3 行')
    if (markdown) for (const marker of [citation, page.locator('.material-document .compare-open[data-learning-source]').first()]) {
      await expect(marker.locator('.citation-name')).toHaveText(name)
      expect(await marker.locator('.citation-name').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
      expect(await marker.locator('.citation-location').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
    await expect(page.getByRole('switch', { name: '收起引用' })).toHaveCount(0)
    const compact = page.getByRole('menuitem', { name: '收起引用' })
    const citedEquations = page.locator('.material-document .formatted-content-equation:has(> [data-learning-source])')
    const tail = page.locator('.citation-tail').filter({ hasText: '作。' })
    const checkAlignment = async () => {
      const offsets = await tail.evaluate(node => {
        const text = document.createRange()
        text.selectNodeContents(node.firstChild!)
        const center = (rect: DOMRect) => rect.y + rect.height / 2
        const marker = center(node.querySelector('[data-learning-source]')!.getBoundingClientRect())
        return [text.getBoundingClientRect(), node.parentElement!.querySelector('.katex')!.getBoundingClientRect()]
          .map(rect => Math.abs(center(rect) - marker))
      })
      expect(Math.max(...offsets)).toBeLessThan(3)
      const heights = await page.locator('.material-document button[data-learning-source]').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().height).filter(Boolean))
      expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1)
      await expect(citedEquations).toHaveCount(2)
      for (const equation of await citedEquations.all()) {
        const math = await equation.locator('math').boundingBox()
        const marker = await equation.locator('[data-learning-source]').boundingBox()
        expect(Math.abs(math!.y + math!.height / 2 - marker!.y - marker!.height / 2)).toBeLessThan(3)
        expect(marker!.x).toBeGreaterThanOrEqual(math!.x + math!.width - 1)
      }
    }
    await checkAlignment()
    await paragraphs.last().click({ button: 'right' })
    await expect(compact).toHaveAttribute('data-checked', 'false')
    await compact.click()
    await checkAlignment()
    await expect(tail).toHaveCount(1)
    expect(await tail.evaluate(node => node.getClientRects().length)).toBe(1)
    const number = await citation.getAttribute('data-citation-number')
    expect(number).toMatch(/^\d+$/)
    for (const marker of [citation, paragraphs.last().locator('[data-learning-source]'), page.locator('.material-document .compare-open[data-learning-source]').first()]) {
      await expect(marker.locator('.citation-name')).toBeHidden()
      await expect(marker).toHaveAttribute('data-citation-number', number!)
      expect(await marker.evaluate(node => node.clientWidth)).toBeLessThan(40)
    }
    await expect(citation).toHaveAccessibleName(`${name} · 第 3 行`)
    await page.locator('.learning-scroll').screenshot({path:info.outputPath('compact-citations.png'), animations:'disabled'})
    await citation.hover()
    await expect(page.getByRole('tooltip')).toContainText(name)
    await expect(page.getByRole('tooltip')).toContainText(paragraph)
    await citation.click()
    const panel = page.locator('.compare-reader')
    const documentBody = panel.locator('.citation-reader')
    const quote = documentBody.locator('[data-citation-target]')
    await expect(quote).toHaveText(paragraph)
    await expect(documentBody).toContainText('第一章 🧭')
    await expect(documentBody).toContainText(markdown ? 'import numpy as np' : second)
    await expect(panel.locator('.compare-quote')).toContainText('第 3 行')
    await panel.getByLabel('放大').click()
    await expect(panel).toContainText('110%')
    await panel.getByRole('separator').press('ArrowLeft')
    await expect(panel.getByRole('separator')).toHaveAttribute('aria-valuenow','46')
    await panel.locator('.compare-scroll').dispatchEvent('wheel')
    await expect(button('跟随讲义')).toHaveAttribute('aria-pressed','false')
    await button('跟随讲义').click()
    await expect(button('跟随讲义')).toHaveAttribute('aria-pressed','true')
    await expect(panel.locator('nav button')).toHaveCount(2)
    expect(await page.locator('.material-document').evaluate(node => node.clientWidth / node.closest('.material-layout')!.clientWidth)).toBeGreaterThan(0.75)
    await page.screenshot({path:info.outputPath('compare.png')})
    await panel.locator('nav button').last().click()
    await expect(page.locator('[data-compared=true]')).toHaveAttribute('data-learning-block','block-2')
    if (transport === 'desktop') {
      await panel.getByLabel('选择对照来源').selectOption({label:'教材.pdf'})
      await panel.getByText('下一页').click()
      await expect(panel.getByRole('img',{name:/第 2 页/})).toBeVisible()
      await panel.getByText('上一页').click()
      await expect(panel.getByRole('img',{name:/第 1 页/})).toBeVisible()
      await button('跟随讲义').click()
      await expect(panel.locator('mark')).toHaveText(paragraph)
    }
    const size = await page.evaluate(() => ({width:innerWidth,height:innerHeight}))
    await page.setViewportSize({width:390,height:800})
    await expect(panel.getByRole('separator')).toBeHidden()
    await expect(quote).toBeVisible()
    await page.screenshot({path:info.outputPath('compact.png')})
    await button('关闭对照').click()
    await page.setViewportSize(size)
    const otherCitation = paragraphs.last().locator('[data-learning-source]')
    await expect(otherCitation).toContainText(markdown ? '第 6 行' : '第 59 行')
    await otherCitation.click()
    if (markdown) {
      await expect(quote.locator('math mtable mtr')).toHaveCount(2)
      await expect(quote).not.toContainText(paragraph)
      await expect(documentBody).toContainText(paragraph)
      await page.screenshot({path:info.outputPath('matrix.png')})
      await button('关闭对照').click()
      await page.locator('.material-document [data-learning-block="block-4"] [data-learning-source]').click()
      const python = documentBody.locator('pre code')
      await expect(quote).toHaveText('import numpy as np')
      await expect(python).toHaveText(code)
      expect(await python.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(14)
      expect(await documentBody.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      await page.screenshot({path:info.outputPath('code.png')})
    } else {
      await expect(quote).toHaveText(second)
      await expect(quote).toBeInViewport()
      await expect(documentBody).toContainText('这是后面的例子。')
      expect(await panel.locator('.compare-scroll').evaluate(node => node.scrollTop)).toBeGreaterThan(0)
    }
    await button('关闭对照').click()
    await expect(panel).toHaveCount(0)
    await otherCitation.click({ button: 'right' })
    await expect(compact).toHaveAttribute('data-checked', 'true')
    await expect(compact).toContainText('✓')
    await compact.click()
    await expect(citation.locator('.citation-name')).toBeVisible()
    await page.locator('.lesson-steps').getByText('下一步').click()
    await expect(page.locator('.lesson-steps')).toContainText('代入矩阵求根')
    const vector = page.locator('.lesson-vector')
    await expect(vector).toContainText('Av = (2.3, 1.6)')
    await vector.locator('svg').click()
    await expect(vector).toContainText('夹角：未定义')
    await vector.getByText('重置').click()
    await vector.getByText('播放变换').click()
    await expect(vector.getByText('播放变换')).toBeEnabled()
    await vector.getByLabel('横坐标').press('ArrowRight')
    await expect(vector).toContainText('v = (1.01, 0.3)')
    const medium = page.locator('.learning-medium').filter({has:vector})
    await medium.getByText('使用文字').click()
    await expect(page.locator('[data-learning-block="block-3"]')).toContainText('观察方向')
    await button('使用向量变换').click()
    await vector.evaluate(node => node.scrollIntoView({block:'start'}))
    await page.screenshot({path:info.outputPath('vector.png')})
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '概览' }).click()
    const plan = page.locator('.study-plans').getByLabel('计划内容')
    await plan.fill('复习向量'); await plan.press('Enter')
    const row = page.locator('.plan-item').filter({ hasText: '复习向量' })
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '标为完成' }).click()
    await expect(row.getByRole('checkbox')).toBeChecked()
    await page.evaluate(value => { window.location.hash = value }, link)
    await expect(paragraphs.first()).toBeVisible()
    await paragraphs.first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '讲这段' }).click()
    const alternateDialog = page.getByRole('dialog', { name: '讲这段' })
    await expect(alternateDialog.locator('.generation-preview')).toContainText('正在生成讲解')
    await expect(alternateDialog.locator('.explanation-stream')).toHaveText('把变换想象成', { timeout: 12000 })
    const explanationRequest = upstream.exchanges.find(entry => entry.body.messages?.some((message: {content?: string}) => message.content?.startsWith('{"learning_target":"representation"')))
    expect(explanationRequest?.body.stream).toBe(true)
    expect(explanationRequest?.body.tool_choice).not.toBe('required')
    expect(explanationRequest?.body.tools?.some((tool: {function: {name: string}}) => tool.function.name === 'deliver_learning_reply')).toBeFalsy()
    await expect(alternateDialog.getByRole('button', {name:'复制讲解'})).toHaveCount(0)
    await page.screenshot({path:info.outputPath('streaming.png')})
    advanceExplanation!()
    await expect(alternateDialog.locator('.explanation-stream')).toHaveText('把变换想象成沿直线')
    finishExplanation!()
    await expect(alternateDialog).toContainText('把变换想象成沿直线拉伸。', { timeout: 12000 })
    await expect(alternateDialog.locator('.generation-preview')).toHaveCount(0)
    await expect(alternateDialog.locator('.explanation-stream')).toHaveCount(0)
    await expect(alternateDialog.locator('blockquote').first()).toHaveText('考察方向保持不变的向量。')
    await expect(alternateDialog.getByRole('button', {name:'展开原文'})).toHaveCount(0)
    await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable:true, value:async (text: string) => { document.body.dataset.explanation = text } }))
    await alternateDialog.getByRole('button', {name:'复制讲解'}).click()
    await expect(page.locator('body')).toHaveAttribute('data-explanation', '把变换想象成沿直线拉伸。')
    await page.keyboard.press('Escape')
    await expect(alternateDialog).toHaveCount(0)
    await paragraphs.first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '讲这段' }).click()
    await expect(alternateDialog).toContainText('把变换想象成沿直线拉伸。')
    expect(perspectives).toEqual(['考察方向保持不变的向量。'])
    await alternateDialog.getByRole('button', {name:'重新生成'}).click()
    await expect(alternateDialog.locator('button[aria-busy=true]')).toContainText('正在生成讲解')
    await expect(alternateDialog).toContainText('把变换想象成沿直线拉伸。')
    await expect(alternateDialog.locator('.explanation-stream math msup')).toHaveCount(1, {timeout:12000})
    await expect(alternateDialog.locator('.explanation-stream')).not.toContainText('```')
    advanceExplanation!()
    await expect(alternateDialog.locator('.explanation-stream th math')).toHaveCount(5)
    advanceExplanation!()
    await expect(alternateDialog.locator('.explanation-stream td')).toContainText(['第 1 次'])
    advanceExplanation!()
    await expect(alternateDialog.locator('.explanation-stream td')).toContainText(['第 3 次'])
    await expect(alternateDialog.locator('.explanation-stream td math')).toHaveCount(1)
    finishExplanation!()
    await expect(alternateDialog.locator('.explanation-stream')).toHaveCount(0, {timeout:12000})
    await expect(alternateDialog.getByRole('heading', {name:'几何直觉'})).toBeVisible({timeout:12000})
    await expect(alternateDialog.locator('math msup')).toHaveCount(1)
    await expect(alternateDialog.getByRole('cell', {name:'非零'})).toBeVisible()
    const interactiveTable = alternateDialog.locator('.formatted-content table').last()
    await expect(interactiveTable.locator('th math')).toHaveCount(5)
    await expect(interactiveTable.locator('th msub mtext')).toHaveText('旧')
    await expect(interactiveTable.locator('td math')).toHaveCount(2)
    await expect(interactiveTable.locator('.formatted-content-math-error')).toHaveCount(0)
    expect(await interactiveTable.innerText()).not.toMatch(/\$|\\text/)
    await expect(alternateDialog.getByText('保存离线文字')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('regenerated.png') })
    await page.keyboard.press('Escape')
    await expect(alternateDialog).toHaveCount(0)
    await paragraphs.first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '讲这段' }).click()
    await expect(alternateDialog.getByRole('heading', {name:'几何直觉'})).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(alternateDialog).toHaveCount(0)
    await page.locator('#message').fill('保留草稿')
    const openSelectedPerspective = async (expected: string) => {
      await page.getByRole('menuitem', { name: '讲这段' }).click()
      await expect(alternateDialog).toContainText('把变换想象成沿直线拉伸。', { timeout: 12000 })
      await expect(alternateDialog.locator('blockquote').first()).toHaveText(expected)
      if (expected === selectedPassage) {
        await page.screenshot({ path: info.outputPath('explanation.png') })
        await alternateDialog.getByRole('button', {name:'展开原文'}).click()
        await alternateDialog.getByRole('button', {name:'收起原文'}).click()
      }
      await page.keyboard.press('Escape')
      await expect(page.locator('#message')).toHaveValue('保留草稿')
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await paragraphs.first().evaluate(node => {
        const range = document.createRange()
        range.setStart(node.firstChild!, 0); range.setEnd(node.firstChild!, 4)
        document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range)
      })
      await paragraphs.first().click({ button: 'right' })
      await openSelectedPerspective('考察方向')
    }
    await page.evaluate(() => document.getSelection()?.removeAllRanges())
    const start = await paragraphs.first().boundingBox(), end = await paragraphs.last().boundingBox()
    await page.mouse.move(start!.x + 8, start!.y + 8)
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(end!.x + 8, end!.y + 8, { steps: 8 })
    await page.mouse.up({ button: 'right' })
    await openSelectedPerspective(selectedPassage)
    expect(perspectives).toEqual(['考察方向保持不变的向量。', '考察方向保持不变的向量。', '考察方向', selectedPassage])
    const table = page.locator('.material-document .learning-table-scroll')
    const tableQuote = '方向对照\n特征值\n方向\n正数\n不变\n负数\n反转'
    await table.locator('td').first().click({ button: 'right' })
    await expect(table).toHaveClass(/cm-target/)
    expect(await page.getByRole('menuitem').allTextContents()).toEqual(blockActions)
    await openSelectedPerspective(tableQuote)
    expect(perspectives.at(-1)).toBe(tableQuote)
    for (const reverse of [false, true]) {
      await table.evaluate(node => node.scrollIntoView({ block: 'center' }))
      const endpoints = [table.locator('td').last(), page.getByText('比较两种情况。', { exact: true })]
      if (reverse) endpoints.reverse()
      await endpoints[0]!.hover()
      await page.mouse.down({ button: 'right' })
      await endpoints[1]!.hover()
      await page.mouse.up({ button: 'right' })
      await expect(page.getByRole('menu', { name: '已选中 2 段' })).toBeVisible()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(blockActions)
      await page.getByRole('menuitem', { name: '引用', exact: true }).click()
      const reference = page.getByRole('group', { name: '讲义选段' })
      await expect(reference.locator('span')).toHaveText(`${tableQuote}\n比较两种情况。`)
      await reference.getByRole('button', { name: '取消关联' }).click()
    }
    const update = page.locator('.material-document p').filter({ hasText: '估计期望奖励' })
    const equation = page.locator('.material-document .formatted-content-equation').first()
    await update.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await update.hover()
    await page.mouse.down({ button: 'right' })
    const lastParagraph = page.getByText('记录最终结果。', { exact: true })
    await lastParagraph.hover()
    await page.mouse.up({ button: 'right' })
    await page.getByRole('menuitem', { name: '已理解' }).click()
    await expect(update).toHaveClass(/study-ink-g/)
    await expect(page.locator('.study-ink-run')).toHaveCount(1)
    await expect(page.locator('.study-ink-joined')).toHaveCount(4)
    await expect(update).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    const coverage = await update.evaluate(node => {
      const background = getComputedStyle(node, '::before')
      const last = document.querySelectorAll('.study-ink-joined')[3]!
      return { color: background.backgroundColor, extra: parseFloat(background.height) - (last.getBoundingClientRect().bottom - node.getBoundingClientRect().top) }
    })
    expect(coverage.color).not.toBe('rgba(0, 0, 0, 0)')
    expect(coverage.extra).toBeGreaterThan(0)
    await expect(update.locator('math.study-ink-g')).toHaveCount(0)
    await expect(equation.locator('math.study-ink-g')).toHaveCount(1)
    expect(await page.evaluate(() => Array.from(CSS.highlights.get('study-g') ?? [], range => range.toString()).join(''))).toBe(selectedPassage.slice(0, 4))
    expect(await page.evaluate(() => Array.from(CSS.highlights.get('study-g') ?? []).some(range => range.startContainer.parentElement?.closest('math')))).toBe(false)
    await page.locator('.learning-scroll').screenshot({ path: info.outputPath('math-ink.png'), animations: 'disabled' })
    const selectPassage = () => paragraphs.evaluateAll(nodes => {
      nodes[0]!.parentElement!.scrollIntoView({ block: 'center' })
      const range = document.createRange()
      range.setStartBefore(nodes[0]!)
      range.setEndAfter(nodes[1]!)
      document.getSelection()!.removeAllRanges()
      document.getSelection()!.addRange(range)
    })
    await selectPassage()
    await page.getByRole('group', { name: '划词工具栏' }).getByRole('button', { name: '制卡' }).click()
    await expect.poll(() => cardInput).toBe(selectedPassage)
    const selectionDraft = page.getByRole('dialog', { name: '模型制卡审批' })
    await expect(selectionDraft.getByRole('checkbox')).toHaveCount(3)
    await selectionDraft.getByLabel('关闭弹窗').click()
    await expect(selectionDraft).toHaveCount(0)
    await selectPassage()
    await expect(page.getByRole('group', { name: '划词工具栏' })).toBeVisible()
    await paragraphs.first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '在资料库中搜索' }).click()
    await expect(page.getByLabel('搜索资料', { exact: true })).toHaveValue(selectedPassage.replaceAll('\n', ''))
    await expect(page.getByRole('group', { name: '划词工具栏' })).toHaveCount(0)
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '学习', exact: true }).click()
    await expect(paragraphs).toHaveCount(2)
    await selectPassage()
    await expect(page.getByRole('group', { name: '划词工具栏' })).toBeVisible()
    await button('新建学习任务').click()
    await page.getByLabel('任务名称').fill('独立选区')
    await button('创建任务').click()
    await expect(page.getByRole('heading', { name: '还没有讲义' })).toBeVisible()
    await expect(page.getByRole('group', { name: '划词工具栏' })).toHaveCount(0)
    await page.keyboard.press('h')
    await expect(page.getByRole('dialog', { name: '标注', exact: true })).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await app.close()
    await upstream.close()
    await rm(directory, { recursive:true, force:true })
  }
})
