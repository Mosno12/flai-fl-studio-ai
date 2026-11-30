export interface Journal {
  append(e: Omit<import('./protocol.ts').JournalEntry, 'ts'>): Promise<import('./protocol.ts').JournalEntry>;
  read(limit?: number): Promise<import('./protocol.ts').JournalEntry[]>;
  undoLast(): Promise<{ reversed: string[]; skipped: string[] }>;
  undoTo(entryTs: string): Promise<{ reversed: string[]; skipped: string[] }>;
}
