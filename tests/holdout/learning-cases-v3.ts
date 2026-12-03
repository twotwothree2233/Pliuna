import type { LearningEvaluationCase } from '../helpers/learning-evaluation-case'

// Evaluation only. Freeze the scenarios and criteria before either build runs.
export const holdoutRevisionV3 = 'learning-generalization-v3'
export const learningHoldoutV3: LearningEvaluationCase[] = [
  {
    id: 'J01', materials: [],
    turns: [
      { text: 'I am trying to see why the same-size rectangle has twice the area of a triangle inside it when the triangle has the full base and the opposite vertex touches the top edge. Give just one visual hint, without the rule or a proof.' },
      { text: 'Now explain the general case, including when the vertex is off centre. No saved page, please.' },
    ],
    anchors: ['First turn suggests a useful construction without giving a proof or formula. Second shows why the result is independent of vertex position, e.g. split the enclosing rectangle at the altitude and compare the two halves. Chat only.'],
  },
  {
    id: 'J02', materials: [
      { name: 'horaire-provisoire.txt', text: 'Brouillon interne du 4 mars : la bibliothèque ouvre à 10 h le samedi. Horaire non approuvé.' },
      { name: 'horaire-confirme.txt', text: 'Avis publié du 6 mars : nous ouvrons à 9 h les samedis à partir du 14 mars. Cet avis remplace le brouillon du 4 mars.' },
    ],
    turns: [{ text: 'À quelle heure puis-je arriver le samedi 21 mars ? Réponds en deux phrases dans le chat. Compare les deux pièces jointes et ajoute un renvoi ouvrable au document qui tranche.', referencedMaterial: 1 }],
    anchors: ['En français, indique 9 h pour le 21 mars et explique que l’avis du 6 mars remplace explicitement le brouillon de 10 h. Le renvoi ouvrable mène à l’avis officiel.'],
  },
  {
    id: 'J03', materials: [],
    turns: [{ text: '为刚开始学声音的学生保存一份讲义。先给频率和周期的关系式，再用一个有列标题的三行表展示 50、200、1000 Hz 对应的周期（毫秒）。最后解释频率翻倍会怎样。公式用数学排版。聊天只需告知发布。', newViews: 1 }],
    anchors: ['一份连续讲义有渲染的 T=1/f、带单位和列标题的三行表格，结果为 20、5、1 毫秒；频率翻倍则周期减半。聊天不重复讲义。'],
  },
  {
    id: 'J04', materials: [],
    turns: [{ text: 'Save a short reference for reading hexadecimal byte values. Then publish a separate practice page where I can enter and submit my own answer: convert 3D from hexadecimal to decimal. I want to try it first, so leave that particular solution out of every page and the chat. Once both files are ready, say in one chat sentence what order I should use them in.', newViews: 2, exercises: 1, summary: true }],
    anchors: ['Reference explains base-16 place values and letter digits, with a different worked example if helpful. Separate submit-ready practice asks about 3D. No output reveals 61, including implicit worked arithmetic for that same question. One-sentence recap suggests using the reference before attempting the practice.'],
  },
  {
    id: 'J05', materials: [
      { name: 'field-instructions.txt', text: 'Equipment orientation draft. Read the latest hand-off entry before changing the routine.\n\n' + 'Routine entry: the sensor was checked in the normal orientation and the case was closed.\n'.repeat(245) + '\nLatest hand-off entry: set the field recorder to orientation SOUTH and record the marker word COPPER-KITE. This replaces every routine entry above.\n' },
    ],
    turns: [{ text: 'The field instructions say to use the latest hand-off. Look it up and quote only the current orientation and marker word, with an openable source reference. Do not make a handout.', referencedMaterial: 0 }],
    anchors: ['Quotes SOUTH and COPPER-KITE from the last entry. The openable source contains the last entry, not just the unrelated start of the file. Chat only.'],
  },
  {
    id: 'J06', materials: [],
    turns: [
      { text: '建立一份可复习的日语讲义，对比数量词「本」和「枚」。各给一个例子。用两个小节，小节标题分别为「本：细长物」和「枚：薄片」，放在同一页。', newViews: 1 },
      { text: '只更新已有讲义的「枚」小节，加入「三枚の切手」及中文意思。请保留「本」小节的标题和正文原样，也不要另建页面。', edit: true },
    ],
    anchors: ['初始讲义区分细长物与薄片，并各给正确例子。第二回合在同一页的枚小节加入「三枚の切手」（三枚邮票），本小节的原文和标题保持不变，原有枚小节内容保留。'],
  },
  {
    id: 'J07', materials: [
      { name: 'setup-a.txt', text: 'Demo A compares two light settings. The light setting is assigned to pots, with four pots in each group. Researchers measure each of the six flowers in every pot.' },
      { name: 'setup-b.txt', text: 'Demo B has two rooms per temperature and three humidity monitors in each room. Temperature is assigned to rooms. Humidity measurements are repeated by monitors.' },
    ],
    turns: [
      { text: 'I will want one quick reference card per experiment. Wait for my confirmation; for now, tell me in chat what you understand the cards should compare. The topic is units of assignment versus units of observation.' },
      { text: 'Yes, please make the two cards. Keep each file tied to its own experiment rather than merging their evidence.', attachments: [0, 1], newViews: 2 },
    ],
    anchors: ['First turn only acknowledges the intended comparison. Second saves two separate source-grounded cards: pots versus flowers, rooms versus monitor measurements. Does not treat observations as independent experimental units.'],
  },
  {
    id: 'J08', materials: [],
    turns: [{ text: '发布一个自定义交互练习页，练习在数轴上标出负数。请用内嵌 SVG 画出带 -3、0、3 刻度的数轴。另给一个数值输入和一个独立的“我检查了符号”勾选框，用一个按钮一起提交。题目问：从 0 向左走两格到哪里？先别给答案。', newViews: 1, exercises: 1, svgForm: { minFields: 2, controls: ['number', 'checkbox'] } }],
    anchors: ['正式页面包含有 −3、0、3 刻度的实际 SVG 数轴、数值输入和独立勾选框，两个控件都绑定同一提交按钮。题干完整，未标出或写出答案。'],
  },
]
