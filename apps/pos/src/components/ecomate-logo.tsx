import type { SVGProps } from 'react'
import { cn } from '../lib/utils'

/** Real EcoMate three-leaf mark (same paths as admin EcoMateLogo). */
export function EcoMateLogo({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg id='ecomate-logo' viewBox='0 0 192 192' xmlns='http://www.w3.org/2000/svg' fill='currentColor' className={cn('size-6', className)} {...props}>
      <title>EcoMate</title>
      <path d='M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z' />
      <path d='M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z' />
      <path d='M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z' />
    </svg>
  )
}
