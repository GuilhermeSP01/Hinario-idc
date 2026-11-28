import type { Hymn } from '@hinario/hymns-contracts';
export type { SectionType, HymnSection, Hymn, HinarioMetadata } from '@hinario/hymns-contracts';

export function compareHymns(a: Hymn, b: Hymn): number {
  return a.number === b.number
    ? a.title.localeCompare(b.title, 'pt-BR')
    : (a.number ?? Infinity) - (b.number ?? Infinity);
}

export function formatHymnTitle(hymn: Hymn): string {
  return hymn.number === null ? hymn.title : `${hymn.number}. ${hymn.title}`;
}

export interface HymnSearchResult {
  hymn: Hymn;
  score: number;
  matchField: 'number' | 'title' | 'lyrics';
  /** Linha da letra onde o termo buscado foi encontrado (quando aplicável) */
  matchedSnippet?: string;
}
