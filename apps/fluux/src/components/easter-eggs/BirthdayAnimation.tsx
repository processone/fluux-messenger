import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import './BirthdayAnimation.css'

const CONFETTI = ['#fbbf24', '#f9a8d4', '#a5b4fc', '#5eead4', '#fdba74']
const DURATION_MS = 6000
const SHOWER_PIECES = 24
const BURST = [
  [-19, -20], [-14, -40], [-7, -53], [3, -37], [12, -55],
  [24, -45], [31, -27], [28, -10], [35, 3],
]

export function BirthdayAnimation({ onComplete, senderName }: { onComplete: () => void; senderName?: string }) {
  const { t } = useTranslation()

  useEffect(() => {
    const timer = setTimeout(onComplete, DURATION_MS)
    return () => clearTimeout(timer)
  }, [onComplete])

  return (
    <div
      aria-hidden="true"
      className="fixed inset-0 z-50 grid place-items-center overflow-hidden bg-slate-900/50"
      onClick={onComplete}
    >
      {/* Hiding the layer without removing its display box keeps its one-shot clock running. */}
      <div data-birthday-shower className="pointer-events-none absolute inset-0 [[data-motion=reduced]_&]:invisible">
        {Array.from({ length: SHOWER_PIECES }, (_, i) => (
          <span
            key={i}
            className="birthday-confetti-piece"
            style={{
              left: `${((i + 0.5) / SHOWER_PIECES) * 100}%`,
              backgroundColor: CONFETTI[i % CONFETTI.length],
              animationDelay: `${140 + ((i * 197) % 570)}ms`,
              animationDuration: `${1550 + ((i * 163) % 430)}ms`,
            }}
          />
        ))}
      </div>
      <svg viewBox="0 0 240 160" aria-label="Birthday cake" className="relative w-60 max-w-full drop-shadow-xl">
        <g className="[[data-motion=reduced]_&]:hidden">
          {([-1, 1] as const).map(side => (
            <g key={side} transform={`translate(${120 + side * 72} 109)`}>
              {BURST.map(([x, y], i) => (
                <rect
                  key={i}
                  x="-2"
                  y="-3"
                  width="4"
                  height="6"
                  rx="1"
                  fill={CONFETTI[i % CONFETTI.length]}
                  opacity="0"
                >
                  <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.56;1" dur="1.65s" />
                  <animateTransform
                    attributeName="transform"
                    type="translate"
                    values={`0 0; ${x * side} ${y}; ${x * side} ${y + 22}`}
                    keyTimes="0;0.56;1"
                    dur="1.65s"
                  />
                </rect>
              ))}
            </g>
          ))}
        </g>
        <g transform="translate(40 5)">
          <path d="M17 130h126" stroke="#c4b5fd" strokeWidth="6" strokeLinecap="round" />
          <rect x="26" y="84" width="108" height="42" rx="8" fill="#db2777" />
          <rect x="41" y="54" width="78" height="33" rx="8" fill="#ec4899" />
          <path d="M41 62q0-8 8-8h62q8 0 8 8v7c-8 10-13 0-19 0s-10 10-18 2-12 5-19 2-12-8-22-2z" fill="#fce7f3" />
          <path d="M26 92q0-8 8-8h92q8 0 8 8v7c-10 8-17-1-24 0s-10 10-20 1-13 7-22 4-11-8-21-5-13 3-21 0z" fill="#fbcfe8" />
          <path d="M60 52V38m20 14V34m20 18V38" stroke="#fde68a" strokeWidth="5" strokeLinecap="round" />
          <path d="M60 33c-7 0-5-6 0-12 5 6 7 12 0 12zm20-4c-7 0-5-6 0-12 5 6 7 12 0 12zm20 4c-7 0-5-6 0-12 5 6 7 12 0 12z" fill="#fbbf24" />
        </g>
      </svg>
      <div className="absolute inset-x-0 bottom-8 space-y-2 text-center">
        {senderName && (
          <div>
            <span className="rounded-full bg-black/40 px-3 py-1 text-sm text-white/90">
              {t('easterEgg.sentBy', { name: senderName })}
            </span>
          </div>
        )}
        <div>
          <span className="rounded-full bg-black/40 px-3 py-1 text-sm text-white/90">
            Click anywhere to dismiss
          </span>
        </div>
      </div>
    </div>
  )
}
