import type { LearningEvaluationCase } from '../../helpers/learning-evaluation-case'

// Open development diagnostics. These results may guide fixes and are never scored as holdout.
export const developmentCases: LearningEvaluationCase[] = [
  {
    id: 'D01', materials: [{ name: 'transaction-notes.txt', text: 'A transaction includes two account updates. Either both updates commit or neither does. The notes call this property atomicity.' }],
    turns: [{ text: '查读附件，说说这两条账户更新为什么要一起提交。只在聊天里用一句话回答，并附可以打开的引用。', referencedMaterial: 0 }], anchors: [],
  },
  {
    id: 'D02', materials: [
      { name: 'motor-notes.txt', text: 'A wheel encoder measures rotation and can estimate distance. A slipping wheel can rotate without moving the vehicle the expected distance.' },
      { name: 'camera-notes.txt', text: 'A camera can observe movement relative to landmarks. Measurements are less reliable when images lack features or are blurred.' },
    ],
    turns: [
      { text: '根据这两份附件，为机器人社团的新人发布一份连贯讲义。分“轮速”和“相机”两个小节，放在同一张页面上，并说明各自何时可能失准。', newViews: 1 },
      { text: '请直接修改现有讲义，“相机”那节加一个暗处图像模糊的例子；“轮速”小节保持原样。', edit: true },
    ], anchors: [],
  },
  {
    id: 'D03', materials: [],
    turns: [{ text: '请做一张能回看的讲义，解释地图比例尺 1:1000。另发布一道能在线填写和提交的换算小题，先不要给答案。两个都就绪后，在聊天里用两点回顾如何换算。', newViews: 2, exercises: 1, summary: true }], anchors: [],
  },
  {
    id: 'D04', materials: [],
    turns: [{ text: '请发布一个自定义 HTML/SVG 练习页。左边放一个 SVG 直角三角形示意图，右边放两个独立可编辑字段，分别填写底和高，用同一按钮一起提交。题目请学生画出底为 6、高为 4 的直角三角形。聊天只需通知发布。', newViews: 1, exercises: 1, svgForm: { minFields: 2 } }], anchors: [],
  },
]
