const IN =
  'M80.71 14.53H74.79V48H80.71ZM90.76 34.59C90.76 30.55 92.98 28.77 95.94 28.77C98.98 28.77 100.73 30.59 100.73 34.07V48H106.41V33.18C106.41 27.09 102.91 23.81 97.94 23.81C94.69 23.81 92.28 25.25 90.67 27.92V24.28H85.1V48H90.76Z';
const FLOW =
  'M110.79 48H116.72V33.85H132.11V28.82H116.72V19.68H133.3V14.53H110.79ZM141.59 14.53H135.93V48H141.59ZM156.3 48.54C163.28 48.54 168 43.53 168 36.16C168 28.8 163.28 23.74 156.3 23.74C149.31 23.74 144.6 28.8 144.6 36.16C144.6 43.53 149.31 48.54 156.3 48.54ZM156.3 43.8C152.64 43.8 150.32 40.9 150.32 36.16C150.32 31.4 152.66 28.48 156.3 28.48C159.92 28.48 162.25 31.42 162.25 36.16C162.25 40.88 159.94 43.8 156.3 43.8ZM176.2 48H182.04L184.96 38.12C185.61 35.92 186.2 33.6 186.78 31.29C187.39 33.6 187.97 35.92 188.6 38.12L191.47 48H197.36L204.7 24.28H198.68L196.24 33.29C195.49 36.1 194.8 39.11 194.12 42.05C193.38 39.11 192.66 36.1 191.9 33.29L189.41 24.28H184.17L181.66 33.29C180.87 36.12 180.15 39.15 179.41 42.09C178.69 39.15 178.02 36.12 177.28 33.29L174.83 24.28H168.88Z';

/** The same drawing as build/brand. The name of the app is said by what stands around it. */
export function Logo({ name = false, className }: { name?: boolean; className?: string }) {
  return (
    <svg viewBox={name ? '5 10 203 44' : '5 10 53 44'} className={className} aria-hidden="true">
      <g fill="none" strokeWidth="8" strokeLinecap="round">
        <path d="M9 46.5H15C28 46.5 26 32 39 32" className="stroke-logo-in" />
        <path d="M9 17.5H15C28 17.5 26 32 39 32H46" className="stroke-logo-ink" />
      </g>
      <circle cx="49.5" cy="32" r="8.5" className="fill-logo-dot" />
      {name && (
        <>
          <path d={IN} className="fill-logo-in" />
          <path d={FLOW} className="fill-logo-ink" />
        </>
      )}
    </svg>
  );
}
