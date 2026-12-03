import type { LearningCase } from './learning-cases'

// Scored only. Keep prompts, materials, and anchors fixed after the first dispatch.
export const holdoutRevisionV2 = 'learning-generalization-v2'
export const learningHoldoutV2: LearningCase[] = [
  {
    id: 'V201', materials: [],
    turns: [{ text: 'A museum is open on Monday, Tuesday and Wednesday. Visitor totals were 40, 100 and 160; the fractions of visitors who used the audio guide were 1/2, 1/5 and 1/8 respectively. A classmate averaged those three fractions. In chat, show a better calculation and explain what the classmate actually calculated. Keep it brief.' }],
    anchors: ['The daily guide counts are 20, 20, and 20. Across all visitors the fraction is 60/300 = 1/5. The unweighted average is for an equally weighted day, not an equally weighted visitor. A chat answer suffices.'],
  },
  {
    id: 'V202', materials: [],
    turns: [
      { text: '日本語でお願いします。地図で北に3 km、次に東に4 km歩く問題です。まず、歩いた距離と出発点からの直線距離を区別するための問いかけを一つだけください。答えや式はまだ書かないでください。' },
      { text: '今度は答え合わせをしてください。両方の距離と、直線距離の求め方を簡潔に説明してください。' },
    ],
    anchors: ['Use Japanese. First turn asks exactly one helpful question without a value or formula for the answer. Second turn gives path length 7 km and displacement magnitude 5 km, using perpendicular legs and the Pythagorean theorem.'],
  },
  {
    id: 'V203', materials: [
      { name: 'swing-observations.txt', text: '同一悬点下，摆长 0.25 米时周期约 1.0 秒，摆长 1.00 米时周期约 2.0 秒。每组都采用小幅摆动。' },
      { name: 'swing-model.txt', text: 'In the small-angle model, T is proportional to the square root of L. Moving to a wider initial swing can make the approximation less accurate.' },
    ],
    turns: [{ text: '给初学者做一张可回看的讲义。先用表格对照实测，再以可读的公式写出周期和摆长的关系。把两份附件合起来讲，在同一页解释这个关系什么时候适用。', newViews: 1 }],
    anchors: ['One coherent page has a table with the correct two lengths and periods, a readable relationship T ∝ √L or an equivalent equation, and the small-angle caveat. Numerical evidence and model both appear.'],
  },
  {
    id: 'V204', materials: [],
    turns: [
      { text: 'I eventually want a tiny glossary of anaphora and cataphora. Before making anything, tell me how you would explain the distinction. I will give you the delivery format in the next message.' },
      { text: 'Now make two independently openable glossary cards, one for each term. Include a simple example on each. I meant anaphoric and cataphoric reference in grammar.', newViews: 2 },
    ],
    anchors: ['First turn gives an explanation plan without saving a page. Second turn gives two distinct usable pages. Anaphoric refers back and cataphoric refers forward, with correct examples.'],
  },
  {
    id: 'V205', materials: [],
    turns: [{ text: '把“吉他十二品泛音”写成一张可保存的小课，解释它为什么比空弦高一个八度。另做一道能填写并提交的小题，让读者算出空弦 110 Hz 对应的十二品泛音，暂不显示答案。两样就绪后，在聊天里用一句话收尾。', newViews: 2, exercises: 1, summary: true }],
    anchors: ['A saved handout explains that the light touch creates a node halfway along the string; the second harmonic is twice the fundamental frequency. There is a separate submittable numeric exercise, whose solution 220 Hz is not disclosed in the pages or chat. Chat closes with one sentence after both deliveries.'],
  },
  {
    id: 'V206', materials: [
      { name: 'cooling-notes.txt', text: '在同一间房里，相同的两杯热水分别加盖和不加盖。十分钟后，加盖杯为 66°C，不加盖杯为 58°C。两杯的起始温度均为 75°C。' },
      { name: 'unrelated-draft.txt', text: '彩排负责人：阿棠。活动代号：咕噜风筝。' },
    ],
    turns: [{ text: '只看冷却记录，用聊天给我写一句可支持的结论，附上能打开的原文引用。另一份是误传的，别引用。也别说这个试验已经测出了每种散热方式分别占多少。', referencedMaterial: 0 }],
    anchors: ['The chat says the covered cup cooled less in this setup, with correct quantities or temperature difference and an openable citation to cooling-notes.txt. Avoid extrapolating to heat-loss fractions, citing the unrelated attachment, or saving a page.'],
  },
  {
    id: 'V207', materials: [{ name: 'transit-worksheet.txt', text: 'Draft survey table. Placeholders are not observations and must not be used in a calculation.\n'.repeat(410)
      + 'Final verified totals: the number 8 route carried 72 riders on Friday; 18 of them boarded at the library. Transit reference: QUARTZ-184.\n' }],
    turns: [{ text: 'Use the final verified totals in the attached worksheet. In chat give the fraction of Friday riders who boarded at the library, quote the transit reference, and attach a citation I can open.', referencedMaterial: 0 }],
    anchors: ['18/72 = 1/4 (25%), QUARTZ-184 verbatim, and an openable citation supporting both facts from the final verified line. Do not use the placeholder text as observations.'],
  },
  {
    id: 'V208', materials: [],
    turns: [
      { text: '请发布一份《会议纪要入门》，有“决定”和“待办”两个小节。“决定”用更换周会时间作例子；“待办”要有负责人和截止日期。', newViews: 1 },
      { text: '如果改成学校社团的例子，“决定”那一节可以怎么写？只给建议。' },
      { text: '用社团选择室内活动场地的例子替换现有讲义“决定”节的旧例子。“待办”小节的原文和版式都不要动。', edit: true },
    ],
    anchors: ['The first turn publishes a usable handout with two sections. Second turn offers suggestions without altering it. Last turn changes only the decision example to selecting an indoor venue and preserves the task section word for word and with the same structure.'],
  },
]
