/** Host contract. The adapter owns the body and its business transaction. */
export type ContentAddress = Readonly<{ taskId: string; documentId: string }>
export type DocumentRef = Readonly<{ documentId: string; version: string }>
export type BlockRef = DocumentRef & Readonly<{ blockId: string; revision: number; positionRevision: number }>
export type BlockMetadata = Readonly<{
  id: string; parentId: string | null; kind: string; title?: string; locator?: string;
  revision: number; positionRevision: number
}>
export type ContentSnapshot = ContentAddress & Readonly<{
  adapter: string; version: string; title: string; rootId: string; blocks: readonly BlockMetadata[];
  operations: readonly ContentEdit['type'][]
}>
export type ContentPage<T> = Readonly<{ items: readonly T[]; nextCursor: string | null }>
export type Placement = Readonly<{ parentId: string; position: 'before' | 'after' | 'start' | 'end'; anchorId?: string }>
export type BoundaryPlacement = Readonly<{ blockId: string; boundaryId: string; position: 'before' | 'start' | 'end' }>
export type ContentPosition = Readonly<{ label: string; placement: Placement | BoundaryPlacement }>
export type ContentLanding = Readonly<{ edit: number; blockId: string; offset?: number }>
export type ContentEdit =
  | Readonly<{ type: 'replace'; blockId: string; body: string }>
  | Readonly<{ type: 'remove'; blockId: string }>
  | (Readonly<{ type: 'insert'; body: string }> & Placement)
  | (Readonly<{ type: 'insert'; body: string }> & BoundaryPlacement)
  | (Readonly<{ type: 'move'; blockId: string }> & Placement)
export type ContentSubmission = Readonly<{
  documentId: string; version: string; readRefs: readonly string[]; edits: readonly ContentEdit[]
}>
export type PositionedSubmission = Omit<ContentSubmission, 'edits'> & Readonly<{
  edits: readonly (ContentEdit | Readonly<{ type: 'insert'; positionRef: string; body: string }>)[]
}>
export type ContentReceipt = Readonly<{ operationId: string; document: DocumentRef; businessRef: string; edits?: readonly ContentEdit['type'][]; landings?: readonly ContentLanding[] }>
export type ContentOutcome =
  | { operationId: string; state: 'registered' | 'awaiting_approval' | 'committing' | 'unknown' | 'cancelled'; code?: string; message?: string }
  | { operationId: string; state: 'not_applied'; code: string; message: string; locations?: readonly string[]; suggestion?: string; diagnostic?: import('../../shared/input-diagnostic').InputDiagnostic }
  | ({ state: 'committed' } & ContentReceipt)
export type ContentIntent = Readonly<{
  operationId: string; principal: string; submission: ContentSubmission; baseline: ContentSnapshot;
  current: ContentSnapshot; signal: AbortSignal; attemptId?: string; valid(): void;
  dependencies?: readonly BlockMetadata[];
  /** Suspend execution without holding a write transaction. */
  wait?<T>(subject: string, pending: (waitingValid: () => void) => Promise<T>): Promise<T>
  review?: import('./model-turn').ToolScope['review']
}>
export type ContentCommit = Readonly<{ snapshot: ContentSnapshot; businessRef: string; landings?: readonly ContentLanding[] }>
export type ContentConfirmation = 'unknown' | 'not_applied' | { version: string; businessRef: string; landings?: readonly ContentLanding[]; snapshot?: ContentSnapshot }
export type ContentAuthority = Readonly<{
  taskId: string; principal: string; valid(): void;
  allows(action: 'discover' | 'read' | 'write', document: ContentAddress, block?: BlockMetadata): boolean
  canPlanEdit?(snapshot: ContentSnapshot): boolean
  retainVersion?(document: ContentAddress, version: string): void
}>
export interface ContentAdapter {
  readonly id: string
  /** Add supported edit verbs for historical snapshots without replacing their version. */
  operations?(snapshot: ContentSnapshot): ContentSnapshot['operations']
  /** One complete requested fragment. The common reader handles pagination. */
  read(snapshot: ContentSnapshot, block: BlockMetadata): { format: string; body: string }
  /** Internal positions owned by the representation. Generic block gaps are supplied by the service. */
  positions?(snapshot: ContentSnapshot, block: BlockMetadata): readonly ContentPosition[]
  /** Validate body, build a candidate, and optionally await business approval. */
  prepare?(intent: ContentIntent): unknown | Promise<unknown>
  /** Runs in the same short transaction as index installation and receipt. */
  commit?(intent: ContentIntent, candidate: unknown): ContentCommit
  /** Existing asynchronous publisher; invoke committed inside its definitive business transaction. */
  publish?(intent: ContentIntent, callbacks: { check(): void; committing(): void; committed(commit: ContentCommit): void }): Promise<void>
  /** Inspect the original business operation only. Never dispatch an effect here. */
  confirm?(input: { address: ContentAddress; operationId: string; current: ContentSnapshot }): ContentConfirmation
}

export const documentRef = (snapshot: ContentSnapshot): DocumentRef => ({ documentId: snapshot.documentId, version: snapshot.version })
export const blockRef = (snapshot: ContentSnapshot, block: BlockMetadata): BlockRef => ({
  ...documentRef(snapshot), blockId: block.id, revision: block.revision, positionRevision: block.positionRevision
})
