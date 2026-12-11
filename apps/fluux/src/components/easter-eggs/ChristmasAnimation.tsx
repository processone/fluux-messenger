import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface ChristmasAnimationProps {
  onComplete: () => void
  duration?: number // Duration in ms before auto-dismiss
  senderName?: string
}

const SNOW_LAYERS = [
  { count: 28, size: 12, duration: 7, sway: 18, opacity: 0.52 },
  { count: 18, size: 20, duration: 4.8, sway: 32, opacity: 0.92 },
]

function generateSnow() {
  return SNOW_LAYERS.flatMap(layer => Array.from({ length: layer.count }, () => ({
    size: layer.size,
    duration: layer.duration,
    opacity: layer.opacity,
    sway: layer.sway,
    x: Math.random() * 100,
    phase: Math.random() * layer.duration * 0.85,
  })))
}

export function ChristmasAnimation({ onComplete, duration = 6000, senderName }: ChristmasAnimationProps) {
  const { t } = useTranslation()
  const [flakes] = useState(generateSnow)
  const [isVisible, setIsVisible] = useState(true)

  // Auto-dismiss after duration
  useEffect(() => {
    const timer = setTimeout(() => {
      setIsVisible(false)
      // Give time for fade-out animation
      setTimeout(onComplete, 500)
    }, duration)

    return () => clearTimeout(timer)
  }, [duration, onComplete])

  // Click to dismiss early
  const handleClick = () => {
    setIsVisible(false)
    setTimeout(onComplete, 500)
  }

  return (
    <div
      aria-hidden="true"
      className={`fixed inset-0 z-50 pointer-events-none overflow-hidden transition-opacity duration-500 bg-slate-900/50 ${
        isVisible ? 'opacity-100' : 'opacity-0'
      }`}
      onClick={handleClick}
      style={{ pointerEvents: 'auto' }}
    >
      {flakes.map((flake, i) => (
        <svg
          key={i}
          viewBox="0 0 24 24"
          className="pointer-events-none absolute -top-6 animate-fall drop-shadow-sm"
          style={{
            left: `${flake.x}%`,
            width: flake.size,
            height: flake.size,
            animationDuration: `${flake.duration}s`,
            animationDelay: `${-flake.phase}s`,
            color: `rgb(240 249 255 / ${flake.opacity})`,
            '--sway': `${flake.sway}px`,
          } as React.CSSProperties}
        >
          <path
            d="M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7M9 4l3 3 3-3M9 20l3-3 3 3M3.5 10l4.1-1.1L6.5 5M17.5 19l-1.1-3.9 4.1-1.1M6.5 19l1.1-3.9-4.1-1.1M20.5 10l-4.1-1.1L17.5 5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      ))}

      <div className="pointer-events-none absolute inset-0 grid place-items-center px-6 text-center">
        <div className="rounded-2xl bg-slate-950/75 px-5 py-3 text-2xl font-semibold text-white shadow-lg sm:text-4xl">
          Merry Christmas!
        </div>
      </div>

      {/* Click hint at bottom. Dark pill keeps the white text readable when
          the app behind the half-opacity scrim is in light mode. */}
      <div className="absolute bottom-8 inset-x-0 text-center space-y-2">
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
