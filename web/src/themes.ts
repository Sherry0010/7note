import type { ThemeAppearance, ThemeId } from './types';

export interface ThemeDef {
  id: ThemeId;
  appearance: ThemeAppearance;
  pairId: ThemeId;
  chromeHex: string;
  canvasHex: string;
  accentHex: string;
  pdfAccentHex: string;
}

export const THEMES: ThemeDef[] = [
  {
    id: 'editorial-light',
    appearance: 'light',
    pairId: 'editorial-dark',
    chromeHex: '#F3EFEA',
    canvasHex: '#FDFCFB',
    accentHex: '#4B2546',
    pdfAccentHex: '#4B2546',
  },
  {
    id: 'light',
    appearance: 'light',
    pairId: 'dark',
    chromeHex: '#F0F4F9',
    canvasHex: '#FFFFFF',
    accentHex: '#0B57D0',
    pdfAccentHex: '#0B57D0',
  },
  {
    id: 'sage-light',
    appearance: 'light',
    pairId: 'nord-dark',
    chromeHex: '#EEF3EE',
    canvasHex: '#FBFDFB',
    accentHex: '#2D6A4F',
    pdfAccentHex: '#2D6A4F',
  },
  {
    id: 'editorial-dark',
    appearance: 'dark',
    pairId: 'editorial-light',
    chromeHex: '#1A171E',
    canvasHex: '#121015',
    accentHex: '#CFA0C9',
    pdfAccentHex: '#4B2546',
  },
  {
    id: 'dark',
    appearance: 'dark',
    pairId: 'light',
    chromeHex: '#1E1F20',
    canvasHex: '#131314',
    accentHex: '#A8C7FA',
    pdfAccentHex: '#0B57D0',
  },
  {
    id: 'nord-dark',
    appearance: 'dark',
    pairId: 'sage-light',
    chromeHex: '#1E2430',
    canvasHex: '#151A23',
    accentHex: '#88C0D0',
    pdfAccentHex: '#2B5B84',
  },
];

const THEME_MAP = new Map<string, ThemeDef>(THEMES.map((t) => [t.id, t]));

export function resolveTheme(id: string | undefined | null): ThemeDef {
  return (id && THEME_MAP.get(id)) || THEMES[0];
}
