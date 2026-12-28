import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['web','desktop'] as const) test(`flashcard equations fit both faces: ${transport}`, async ({},info) => {
  const directory = await mkdtemp(join(tmpdir(),'pliuna-card-math-'))
  const app = await launchShell(directory,transport)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button',{name:'创建第一个任务'}).click()
    await page.getByLabel('任务名称').fill('公式复习')
    await page.getByRole('button',{name:'创建任务',exact:true}).click()
    await page.getByRole('navigation', { name: '主导航' }).getByText('练习',{exact:true}).click()
    await page.getByLabel('练习方式').getByText('闪卡').click()
    const cards = page.getByRole('region',{name:'闪卡'})
    await cards.getByRole('button', { name: '卡片库', exact: true }).click()
    await cards.getByLabel('正面').fill(String.raw`如何计算 $A$ 的逆矩阵？
$$A=\begin{pmatrix}a&b\\c&d\end{pmatrix}$$`)
    await cards.getByLabel('背面').fill(String.raw`当 $ad-bc\ne 0$ 时，
$$
\begin{aligned}
A^{-1}&=\frac{1}{ad-bc}\begin{pmatrix}d&-b\\-c&a\end{pmatrix}\\
AA^{-1}&=\frac{1}{ad-bc}\begin{pmatrix}ad-bc&-ab+ba\\cd-dc&-bc+ad\end{pmatrix}\\
&=\begin{pmatrix}1&0\\0&1\end{pmatrix}
\end{aligned}
$$
验证完毕。`)
    await cards.getByText('新建闪卡').click()
    await expect(cards.locator('.flash-library article')).toHaveCount(1)
    await cards.getByText('返回闪卡').click()
    const face = cards.locator('.flash-face')
    await expect(face.locator('math')).toHaveCount(2)
    await cards.getByText('查看答案').click()
    await expect(face.locator('math')).toHaveCount(4)
    for (const width of [1280,320,960]) {
      await page.setViewportSize({width,height:720})
      await expect.poll(() => face.evaluate(element => {
        const bounds = element.getBoundingClientRect()
        return bounds.width <= innerWidth && [element,...element.querySelectorAll('strong,.formatted-content-equation,.practice-content')].every(node =>
          node.scrollHeight <= node.clientHeight+1 && node.scrollWidth <= node.clientWidth+1) && [...element.querySelectorAll('math')].every(math => {
            const box = math.getBoundingClientRect()
            return box.width > 0 && box.left >= bounds.left && box.right <= bounds.right && box.top >= bounds.top && box.bottom <= bounds.bottom
          })
      })).toBe(true)
      await face.screenshot({path:info.outputPath(`formula-${width}.png`),animations:'disabled'})
    }
  } finally {
    await app.close()
    await rm(directory,{recursive:true,force:true})
  }
})
