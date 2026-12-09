const PATHS: Record<string, string> = {
  grid: 'M4 4.5h6.5V11H4z M13.5 4.5H20V11h-6.5z M4 13.5h6.5V20H4z M13.5 13.5H20V20h-6.5z',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4.6 6.5h.01M4.6 12h.01M4.6 17.5h.01',
  half: 'M12 3.2a8.8 8.8 0 0 0 0 17.6V3.2z M12 3.2a8.8 8.8 0 0 1 0 17.6',
  sun: 'M12 7.4a4.6 4.6 0 1 0 0 9.2 4.6 4.6 0 0 0 0-9.2z M12 2.2v1.9M12 19.9v1.9M2.2 12h1.9M19.9 12h1.9M5.1 5.1l1.3 1.3M17.6 17.6l1.3 1.3M18.9 5.1l-1.3 1.3M6.4 17.6l-1.3 1.3',
  swap: 'M4 8.5h13.5l-3.2-3.2M20 15.5H6.5l3.2 3.2',
  info: 'M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z M12 11.2v5.6M12 7.6h.01',
  close: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
  minus: 'M5.5 12h13',
  plus: 'M12 5.5v13M5.5 12h13',
  check: 'M4.5 12.5l4.6 4.6L19.5 6.8',
  clock: 'M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z M12 7.4v5l3.6 2.1',
  todo: 'M4 4.5h16v15H4z M8 12l2.4 2.4L16 9.2',
  calendar: 'M4 6.5h16v14H4z M4 10.5h16M8 3v4M16 3v4',
  notes: 'M6 3.2h8.5L19 7.7v13.1H6z M14.5 3.2v4.5H19',
  pin: 'M9 3.5h6l-1 5 3 2.5v2H7v-2l3-2.5z M12 13v7.5',
  user: 'M12 4.4a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M5.2 20.2c0-3.4 3-5.6 6.8-5.6s6.8 2.2 6.8 5.6',
  dots: 'M12 6h.01M12 12h.01M12 18h.01',
  refresh: 'M20 12a8 8 0 1 1-2.6-5.9 M20 4v4.5h-4.5',
  external: 'M14 4h6v6 M20 4l-8 8 M18 14v6H4V6h6',
  power: 'M12 3.6v8.2 M7.2 6.6a7.6 7.6 0 1 0 9.6 0'
}

export function Icon({
  name,
  size = 16,
  className,
  strokeWidth = 1.7
}: {
  name: keyof typeof PATHS | string
  size?: number
  className?: string
  strokeWidth?: number
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name] ?? PATHS.grid} />
    </svg>
  )
}
