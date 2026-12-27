export const DOCUMENT_LIMIT = 500_000_000;
export const DOCUMENT_CHUNK_SIZE = 512 * 1024;
export const DOCUMENT_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.txt',
  '.csv',
  '.tsv',
  '.docx',
  '.xlsx',
  '.doc',
  '.xls',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
];

export interface DocumentEntry {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  parentId: string | null;
  size: number;
  createdAt: string;
  createdBy?: string | null;
  version: number;
}

export interface DocumentLibrary {
  entries: DocumentEntry[];
  used: number;
  limit: number;
}
