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
/** Half-open UTF-16 range in the adapter's displayed text. */
export type ContentRange = Readonly<{ start: number; end: number; unit: 'utf16' }>
export type ContentFragment = Readonly<{ id: string; kind: string; range: ContentRange; label: string }>
export type ContentTextLocation = Readonly<{ line: number; offset: number; headingPath: readonly string[] }>
export type ContentInlineContext = Readonly<{
  previous: ContentTextLocation | 'start'; next: ContentTextLocation | 'end';
  boundary?: ContentTextLocation & { type: 'before-heading' | 'body-start' | 'section-end'; id: string };
}>
export type ContentPosition = Readonly<{ label: string; placement: Placement | BoundaryPlacement; inline?: ContentInlineContext }>
export type ContentLanding = Readonly<{ edit: number; blockId: string; offset?: number; range?: ContentRange }>
export type ContentPositionNode = Readonly<{ blockId: string; label: string; kind: string; locator?: string }>
export type ContentPositionSide = { kind: 'start' | 'end' | 'unavailable' } | ({ kind: 'content'; node: ContentPositionNode;
  location?: ContentTextLocation; excerpt?: { text: string; format: string; range: ContentRange; truncated: boolean } })
export type ContentPositionContext = Readonly<{ kind: 'between-blocks' | 'within-block'; container: ContentPositionNode | null;
  previous: ContentPositionSide; next: ContentPositionSide; boundary?: ContentInlineContext['boundary'] }>
export type ContentInsertionReceipt = Readonly<{ edit: number } & ({ state: 'unavailable' } | {
  state: 'available'; inserted: readonly ContentPositionNode[]; range?: ContentRange; context: ContentPositionContext;
})>
export type ContentMoveReceipt = Readonly<{ edit: number } & ({ state: 'unavailable' } | {
  state: 'available'; moved: ContentPositionNode; context: ContentPositionContext;
})>
export type ContentEdit =
  | Readonly<{ type: 'replace'; blockId: string; body: string }>
  | Readonly<{ type: 'replace_fragment'; blockId: string; fragmentId: string; body: string }>
  | Readonly<{ type: 'remove'; blockId: string }>
  | (Readonly<{ type: 'insert'; body: string }> & Placement)
  | (Readonly<{ type: 'insert'; body: string }> & BoundaryPlacement)
  | (Readonly<{ type: 'move'; blockId: string }> & Placement)
export type ContentSubmission = Readonly<{
  documentId: string; version: string; readRefs: readonly string[]; edits: readonly ContentEdit[]
}>
export type PositionedSubmission = Omit<ContentSubmission, 'edits'> & Readonly<{
  edits: readonly (ContentEdit | Readonly<{ type: 'insert'; positionRef: string; body: string }> |
    Readonly<{ type: 'move'; positionRef: string; blockId: string }>)[]
}>
export type ContentReceipt = Readonly<{ operationId: string; document: DocumentRef; businessRef: string; edits?: readonly ContentEdit['type'][];
  landings?: readonly ContentLanding[]; insertions?: readonly ContentInsertionReceipt[]; moves?: readonly ContentMoveReceipt[] }>
export type ContentOutcome =
  | { operationId: string; state: 'registered' | 'awaiting_approval' | 'committing' | 'unknown' | 'cancelled'; code?: string; message?: string }
  | { operationId: string; state: 'not_applied'; code: string; message: string; locations?: readonly string[]; suggestion?: string; diagnostic?: import('../../shared/input-diagnostic').InputDiagnostic }
  | ({ state: 'committed' } & ContentReceipt)
export type ContentPhase = Readonly<{
  attemptId?: string; valid(candidateAttemptId?: string): void;
  /** Suspend execution without holding a write transaction. */
  wait?<T>(subject: string, pending: (waiting: import('./model-turn').ToolWaitScope) => Promise<T>): Promise<{ value: T; phase: ContentPhase }>
}>
export type ContentIntent = ContentPhase & Readonly<{
  operationId: string; principal: string; submission: ContentSubmission; baseline: ContentSnapshot;
  current: ContentSnapshot; signal: AbortSignal;
  dependencies?: readonly BlockMetadata[];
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
  /** Adapter-owned fragments in the same coordinates as its visible text. */
  fragments?(snapshot: ContentSnapshot, block: BlockMetadata): { fragments: readonly ContentFragment[]; body: string; format: string } | undefined
  /** Map an unchanged fragment through confirmed edits. Missing or ambiguous mappings conflict. */
  remapFragment?(baseline: ContentSnapshot, current: ContentSnapshot, block: BlockMetadata, now: BlockMetadata, fragment: ContentFragment): ContentFragment | undefined
  /** Internal positions owned by the representation. Generic block gaps are supplied by the service. */
  positions?(snapshot: ContentSnapshot, block: BlockMetadata): readonly ContentPosition[]
  /** The exact visible text used for block excerpts and within-block coordinates. */
  previewText?(snapshot: ContentSnapshot, block: BlockMetadata): { format: string; body: string }
  landingContext?(snapshot: ContentSnapshot, block: BlockMetadata, range: ContentRange): ContentInlineContext | undefined
  /** Validate body, build a candidate, and optionally await business approval. */
  prepare?(intent: ContentIntent): unknown | Promise<unknown>
  /** Runs in the same short transaction as index installation and receipt. */
  commit?(intent: ContentIntent, candidate: unknown): ContentCommit
  /** Existing asynchronous publisher; invoke committed inside its definitive business transaction. */
  publish?(intent: ContentIntent, callbacks: { check(phase?: ContentPhase): void; committing(phase?: ContentPhase): void; committed(commit: ContentCommit, phase?: ContentPhase): void }): Promise<void>
  /** Inspect the original business operation only. Never dispatch an effect here. */
  confirm?(input: { address: ContentAddress; operationId: string; current: ContentSnapshot }): ContentConfirmation
}

export const documentRef = (snapshot: ContentSnapshot): DocumentRef => ({ documentId: snapshot.documentId, version: snapshot.version })
export const blockRef = (snapshot: ContentSnapshot, block: BlockMetadata): BlockRef => ({
  ...documentRef(snapshot), blockId: block.id, revision: block.revision, positionRevision: block.positionRevision
})
