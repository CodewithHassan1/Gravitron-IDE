/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ['class'],
  content: [
    './src/pages/**/*.{ts,tsx}',
    './src/components/**/*.{ts,tsx}',
    './src/app/**/*.{ts,tsx}',
    './src/src/**/*.{ts,tsx}',
    './src/features/**/*.{ts,tsx}',
  ],
  theme: {
    container: {
      center: true,
      padding: '2rem',
      screens: {
        '2xl': '1400px',
      },
    },
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        ide: {
          background: 'rgb(var(--ide-background) / <alpha-value>)',
          foreground: 'rgb(var(--ide-foreground) / <alpha-value>)',
          panel: 'rgb(var(--ide-panel) / <alpha-value>)',
          surface: 'rgb(var(--ide-surface) / <alpha-value>)',
          border: 'rgb(var(--ide-border) / <alpha-value>)',
          muted: 'rgb(var(--ide-muted) / <alpha-value>)',
          diagnostics: 'rgb(var(--ide-diagnostics) / <alpha-value>)',
          accent: {
            DEFAULT: 'rgb(var(--ide-accent) / <alpha-value>)',
            foreground: 'rgb(var(--ide-accent-foreground) / <alpha-value>)',
          },
        },
        gt: {
          bg: 'var(--gt-bg)',
          surface: 'var(--gt-surface)',
          elevated: 'var(--gt-surface-elevated)',
          border: 'var(--gt-border)',
          'border-strong': 'var(--gt-border-strong)',
          accent: 'var(--gt-accent)',
          'accent-2': 'var(--gt-accent-2)',
        },
      },
      fontFamily: {
        sans: ['var(--font-inter)', 'Inter', 'system-ui', 'sans-serif'],
        mono: [
          'var(--font-jetbrains)',
          'JetBrains Mono',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'monospace',
        ],
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
        card: 'var(--gt-radius-card)',
        control: 'var(--gt-radius-control)',
        pill: 'var(--gt-radius-pill)',
      },
      boxShadow: {
        card: 'var(--gt-shadow-card)',
        elevated: 'var(--gt-shadow-elevated)',
        glow: 'var(--gt-glow)',
      },
      keyframes: {
        'accordion-down': {
          from: { height: '0' },
          to: { height: 'var(--radix-accordion-content-height)' },
        },
        'accordion-up': {
          from: { height: 'var(--radix-accordion-content-height)' },
          to: { height: '0' },
        },
      },
      animation: {
        'accordion-down': 'accordion-down 0.2s ease-out',
        'accordion-up': 'accordion-up 0.2s ease-out',
      },
    },
  },
  plugins: [require('tailwindcss-animate')],
};
