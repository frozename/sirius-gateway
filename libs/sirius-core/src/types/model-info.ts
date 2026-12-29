export interface ModelInfo {
  contextWindow?: number;
  id: string;
  provider: string;
  created?: number;
  ownedBy?: string;
  /** Set by a provider entry that lists this model with tool support. */
  agentic?: boolean;
  /** Register under this exact id: no prefix stripping. */
  exactId?: boolean;
  maxOutputTokens?: number;
}
