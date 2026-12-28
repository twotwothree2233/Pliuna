const paths = {
  warning: 'M8 2 15 14H1ZM8 6v3m0 2.3v.2',
  info: 'M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0ZM8 7v4m0-6v.2',
  play: 'M5 3l8 5-8 5z',
  stop: 'M4 4h8v8H4z',
  usage: 'M3 13V9m5 4V3m5 10V6',
  copy: 'M6 6h8v8H6zM10 4V2H2v8h2',
  plus: 'M8 2v12M2 8h12',
  link: 'M7 6l3-3a2.8 2.8 0 0 1 4 4l-3 3M9 10l-3 3a2.8 2.8 0 0 1-4-4l3-3M6 10l4-4',
  sound: 'M2 6h3l4-3v10l-4-3H2zM11 6q2 2 0 4m2-6q3 4 0 8',
  photo: 'M3 2h10q1 0 1 1v10q0 1-1 1H3q-1 0-1-1V3q0-1 1-1ZM2 12l4-4 3 3 2-2 3 3M11 5.5a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  audio: 'M2 7v2m3-5v8m3-10v12m3-9v6m3-4v2',
  trash: 'M2 4h12M6 4V2h4v2M3.5 4l.7 9q.1 1 1 1h5.6q.9 0 1-1l.7-9M6.5 7v4M9.5 7v4',
  plugin: 'M2 3.5h4V3a2 2 0 1 1 4 0v.5h3v4h.5a1.8 1.8 0 1 1 0 3.6H13v3H9.5v-.6a2 2 0 1 0-4 0v.6H2v-3.6h.5a2 2 0 1 0 0-4H2Z',
  refresh: 'M13.5 7A5.6 5.6 0 1 0 13 11M13.5 3v4h-4',
  edit: 'M2 14l1-4L11 2l3 3-8 8-4 1zM9 4l3 3',
  help: 'M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M6 6a2 2 0 1 1 3 1.7Q8 8 8 9.3M8 11.5h.1',
  focus: 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4',
  sparkle: 'M7 2Q7 8 1 9Q7 9 7 15Q8 9 13 9Q8 8 7 2ZM13 1v4m-2-2h4',
  home: 'M2.5 7.5 8 3l5.5 4.5V13H10V9.5H6V13H2.5Z',
  book: 'M7 3H3q-1 0-1 1v8q0 1 1 1h4ZM9 3h4q1 0 1 1v8q0 1-1 1H9Z',
  cards: 'M4 4h6q1 0 1 1v7q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM6 2h6q1 0 1 1v8',
  upload: 'M8 11V2m-3 3 3-3 3 3M3 10v3h10v-3',
  panel: 'M3 2.5h10q1 0 1 1v9q0 1-1 1H3q-1 0-1-1v-9q0-1 1-1ZM6 3v10m4-6.5L8.5 8 10 9.5',
  palette: 'M8 1.5a6.5 6.5 0 1 0 0 13c3 0-1-5 3-5 6 0 3-8-3-8ZM5 6h.2M8 4.5h.2M11 6h.2M4 9h.2',
  tasks: 'M3 4.5h10M3 8h10M3 11.5h7',
  agent: 'M2.5 3h11v10h-11zM6 3v10',
  doc: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 8h4M6 10.5h4',
  folder: 'M2.5 4h4l1.5 1.5h5.5v7h-11z',
  clock: 'M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM8 5v3l2 1',
  calendar: 'M4 3h8q2 0 2 2v7q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM5 1.5v3m6-3v3M2 6.5h12M5 9h.1m2.9 0h.1m2.9 0h.1M5 11.5h.1m2.9 0h.1',
  search: 'M10.5 6.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM9.5 9.5l4 4',
  chat: 'M2.5 3.5h11v7H8l-3 2v-2H2.5zM5 6h6M5 8h4',
  flow: 'M5 8h3m3-4H8v8h3M2 6.5h3v3H2zM11 2.5h3v3h-3zM11 10.5h3v3h-3z',
  archive: 'M3 6v7h10V6M2 3h12v3H2zM6 9h4',
  pin: 'm9 2 5 5-2 1-1.5 4-2.5-2.5L4 14l3.5-4L5 7.5 9 6z',
  restore: 'M5.5 4 2.5 7l3 3M2.5 7h6.75a3.5 3.5 0 0 1 0 7H8',
  download: 'M8 2.5v7m-3-3 3 3 3-3M3 10v3h10v-3',
  settings: 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  chevron: 'm6 3 5 5-5 5',
  check: 'm3 8 3 3 7-7', more: 'M4 8h.1m3.9 0h.1m3.9 0h.1'
}
export type WorkspaceGlyph = keyof typeof paths
export function WorkspaceIcon({ name }: { name: WorkspaceGlyph }) {
  const gear = name === 'settings'
  return <svg className="workspace-glyph" viewBox={gear ? '0 0 24 24' : '0 0 16 16'} fill="none" stroke="currentColor" strokeWidth={gear ? 1.6 : 1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {gear && <circle cx="12" cy="12" r="3" />}
    <path d={paths[name]} />
  </svg>
}
