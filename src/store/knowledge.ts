/** add_knowledge ids are `${source}::${hash8}`; indexed-file chunk ids never contain the separator. */
export const KNOWLEDGE_ID_SEPARATOR = "::";

export const knowledgeId = (source: string, hash: string): string =>
  `${source}${KNOWLEDGE_ID_SEPARATOR}${hash.slice(0, 8)}`;

export const isKnowledgeId = (id: string): boolean => id.includes(KNOWLEDGE_ID_SEPARATOR);
