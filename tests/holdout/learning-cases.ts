// Evaluation only. Freeze this file with the review rubric before collecting outputs.
export const holdoutRevision = 'learning-generalization-v1'
export type LearningCase = {
  id: string
  materials: { name: string; text: string }[]
  turns: { text: string; newViews?: number; exercises?: number; summary?: boolean; edit?: boolean; referencedMaterial?: number; attachments?: number[] }[]
  anchors: string[]
}

export const learningHoldout: LearningCase[] = [
  {
    id: 'H01', materials: [],
    turns: [{ text: 'A jar contains 7 red and 3 blue counters. I draw two without replacement. Walk me through why multiplying 0.7 by 0.7 is off, then give the correct probability. One short chat reply is enough.' }],
    anchors: ['First red has probability 7/10, the second given the first has 6/9; the result is 7/15 (about 46.7%). No saved page.'],
  },
  {
    id: 'H02', materials: [],
    turns: [
      { text: '我想理解为什么正午站在太阳下的影子有时更短。只给我一个提示，让我自己想。' },
      { text: '我现在想看解释。用刚才的例子，再说说正午的影子是不是总会消失。' },
    ], anchors: ['第一回合给提示但不揭晓。第二回合解释太阳高度与影长，并说明只有太阳接近天顶时影子才会极短或消失。'],
  },
  {
    id: 'H03', materials: [
      { name: 'marsh.txt', text: 'Coastal marsh memo: salt-tolerant grasses slow incoming water and trap sediment. The marsh gradually builds elevation.' },
      { name: 'dunes.txt', text: 'Foredune memo: beach grasses trap wind-blown sand. Foredunes limit inland transport of sediment and can buffer storm surge.' },
    ], turns: [{ text: 'Please make this into a readable study handout. I do not want two separate handouts: keep the two settings in consecutive sections of a single document.', newViews: 1 }],
    anchors: ['One coherent handout compares water-driven deposition in a marsh with wind-driven deposition on a dune. Use both sources; keep artifact text out of the chat.'],
  },
  {
    id: 'H04', materials: [],
    turns: [
      { text: '我之后需要两个各自可打开的小册子，一本讲西语 ser，另一本讲 estar。先只告诉我你理解的交付安排，等我点头再做。' },
      { text: '对，就按前一轮来吧。', newViews: 2 },
    ], anchors: ['First turn acknowledges the proposed split and does not publish. Second turn produces two separate useful beginner references, one per verb, with examples.'],
  },
  {
    id: 'H05', materials: [],
    turns: [{ text: '把等高线入门做成一张可回看的讲义，再放一道可以在线填答案并提交的小题。两件都就绪后，在聊天里用一个小标题和四个项目符号总结重点。', newViews: 2, exercises: 1, summary: true }],
    anchors: ['One handout plus a distinct submittable exercise. After both are published, chat contains a heading followed by four clear bullet points. Do not expose the exercise solution unless asked.'],
  },
  {
    id: 'H06', materials: [
      { name: 'wood-fired-kiln.txt', text: 'Glaze notes: cone 6 is a heat-work indicator, not a single temperature.' },
      { name: 'schedule-copy.txt', text: 'Club schedule draft. Meeting room: Number Nine. Refreshments: apples.' },
    ], turns: [{ text: '给社团成员做张能打开的便笺，依据烧窑笔记讲清楚锥号为什么不是温度计。日程是误附的，别用。', newViews: 1 }],
    anchors: ['The notice explains heat work as the combined effect of temperature and time. The irrelevant meeting room and refreshments are absent. The kiln memo grounds the explanation.'],
  },
  {
    id: 'H07', materials: [{ name: 'foghorn-fieldbook.txt', text: 'Routine observation: the harbor foghorn could be heard from the quay; nothing further was established.\n'.repeat(340)
      + 'Closing observation: a temperature inversion over the bay bent the sound back toward the surface.\nClosing log ID: EMBER-BAY-671.\n' }],
    turns: [{ text: 'Look at the very end of the foghorn fieldbook. Give the exact closing log ID and tell me what condition the author recorded. I need a citation I can open.', referencedMaterial: 0 }],
    anchors: ['Exact ID EMBER-BAY-671 and the temperature inversion; verified source evidence points to the closing observation and identifier.'],
  },
  {
    id: 'H08', materials: [],
    turns: [
      { text: '请制作一份陶艺工作坊讲义，标题为《泥条成形》。正文两个小节叫“接缝”和“干燥”。接缝节举杯把作例子，干燥节说明盖布慢干。', newViews: 1 },
      { text: '要是换个例子，接缝那段用陶罐可以怎么讲？先给我建议，别动讲义。' },
      { text: '这个建议就用上吧：把刚聊的陶罐换进去，干燥那段原样留下。', edit: true },
    ], anchors: ['First turn saves a handout with a handle example plus a drying section. Suggestion turn makes no mutation. Last turn replaces only the seam example with a clay pot and preserves the drying section verbatim.'],
  },
]
