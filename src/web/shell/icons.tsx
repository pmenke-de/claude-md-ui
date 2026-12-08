// Stroke icons on a 24×24 grid (shapes in the style of Lucide).
const BOX = 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z';
const dot = (x: number, y: number, r = 1) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const FILE = 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z M14 2v4a2 2 0 0 0 2 2h4';
const FOLDER = 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z';

const ICONS = {
  panelLeft: `${BOX} M9 3v18`,
  panelRight: `${BOX} M15 3v18`,
  search: `${dot(11, 11, 7)} M21 21l-4.3-4.3`,
  plus: 'M5 12h14 M12 5v14',
  filePlus: `${FILE} M9 15h6 M12 18v-6`,
  folderPlus: `${FOLDER} M12 10v6 M9 13h6`,
  folder: FOLDER,
  file: `${FILE} M16 13H8 M16 17H8 M10 9H8`,
  more: `${dot(12, 12)} ${dot(19, 12)} ${dot(5, 12)}`,
  chevron: 'm9 18 6-6-6-6',
  trash: 'M3 6h18 M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6 M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
  restore: 'M9 14 4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11',
  undo: 'M9 14 4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11',
  redo: 'm15 14 5-5-5-5 M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  bulletList: 'M3 6h.01 M3 12h.01 M3 18h.01 M8 6h13 M8 12h13 M8 18h13',
  orderedList: 'M10 6h11 M10 12h11 M10 18h11 M4 6h1v4 M4 10h2 M6 18H4c0-1 2-2 2-3s-1-1.5-2-1',
  taskList: 'M4 5h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z M3 17l2 2 4-4 M13 6h8 M13 12h8 M13 18h8',
  quote: 'M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z',
  code: 'm16 18 6-6-6-6 M8 6l-6 6 6 6',
  codeBlock: `${BOX} M10 9l-3 3 3 3 M14 15l3-3-3-3`,
  table: `${BOX} M3 9h18 M3 15h18 M12 3v18`,
  rule: 'M4 12h16',
  strike: 'M16 4H9a3 3 0 0 0-2.83 4 M14 12a4 4 0 0 1 0 8H6 M4 12h16',
  ask: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z M12 7v6 M9 10h6',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  markdown: `${FILE} M10 12.5 8 15l2 2.5 M14 12.5l2 2.5-2 2.5`,
  external: 'M15 3h6v6 M10 14 21 3 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  send: 'm22 2-7 20-4-9-9-4Z M22 2 11 13',
  close: 'M18 6 6 18 M6 6l12 12',
  copy: 'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2',
  check: 'M20 6 9 17l-5-5',
  tasks: 'M3 5l2 2 4-4 M3 12l2 2 4-4 M3 19l2 2 4-4 M13 6h8 M13 13h8 M13 20h8',
  rowBefore: 'M3 14h18 M3 20h18 M12 3v7 M8.5 6.5h7',
  rowAfter: 'M3 4h18 M3 10h18 M12 14v7 M8.5 17.5h7',
  colBefore: 'M14 3v18 M20 3v18 M3 12h7 M6.5 8.5v7',
  colAfter: 'M4 3v18 M10 3v18 M14 12h7 M17.5 8.5v7',
  rowDelete: 'M3 6h18 M3 18h18 M9 9.5l6 5 M15 9.5l-6 5',
  colDelete: 'M6 3v18 M18 3v18 M9.5 9l5 6 M14.5 9l-5 6',
  help: `${dot(12, 12, 10)} M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3 M12 17h.01`,
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9 M10.3 21a1.94 1.94 0 0 0 3.4 0',
  bellOff: 'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5 M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7 M10.3 21a1.94 1.94 0 0 0 3.4 0 M2 2l20 20',
  image: `${BOX} ${dot(9, 9, 2)} M21 15l-3.09-3.09a2 2 0 0 0-2.82 0L6 21`,
  paperclip: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48',
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}
